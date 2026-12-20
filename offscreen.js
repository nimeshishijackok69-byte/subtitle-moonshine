const { MSG, STATE, DEFAULTS } = globalThis.LIVE_SUBS;
const {
  createRingBuffer,
  clampSurrogateBoundary,
  getLongestCommonPrefix,
  normalizeTranscript,
  isUsableTranscript,
  parseTokenTable,
  buildHotwordTrie,
  decodeSenseVoice
} = globalThis.LIVE_CORE;
const DIAG = globalThis.LIVE_DIAG;
DIAG.install();

const TARGET_SAMPLE_RATE = 16000;
const VAD_FRAME_SAMPLES = 512;
const VAD_CONTEXT_SAMPLES = 64; // Silero v5 reference wrapper carries 64 samples of left context
const VAD_SPEECH_THRESHOLD = 0.25; // Recovers quiet & BGM-layered speech; CTC confidence gate filters non-speech
const VAD_CONTINUE_THRESHOLD = 0.20; // Keeps soft sentence endings and particles attached
const VAD_SPEECH_ONSET_FRAMES = 3; // 3 consecutive frames (~96ms) to trigger onset
// Endpoint = pure latency: the final decode cannot start until this much
// silence is seen, and the user is staring at a stale line meanwhile. 15
// frames = 480 ms keeps ~15 frames of hysteresis below VAD_CONTINUE_THRESHOLD.
const END_SILENCE_FRAMES = 15;
const END_SILENCE_SAMPLES = END_SILENCE_FRAMES * VAD_FRAME_SAMPLES;
const SPECULATIVE_SILENCE_FRAMES = 11; // 11 * 32ms = 352ms > TAIL_PAD_SAMPLES (350ms)
const SPECULATIVE_SILENCE_SAMPLES = SPECULATIVE_SILENCE_FRAMES * VAD_FRAME_SAMPLES;
const INTERIM_SILENCE_SUPPRESS_SAMPLES = 6 * VAD_FRAME_SAMPLES; // 192ms: avoid doomed interim before speculative final
const SPLIT_FINISH_MIN_SILENCE_SAMPLES = 6 * VAD_FRAME_SAMPLES; // 192ms: require real pause before split-finishing
const VAD_ZERO_SILENCE_HANGOVER = 16; // ~512ms of exact zero audio lets Silero LSTM state decay safely
const ANCHOR_PREROLL_SAMPLES = Math.round(0.40 * TARGET_SAMPLE_RATE); // 0.40s preroll (6,400 samples, 0ms added latency)
const TAIL_PAD_SAMPLES = Math.round(0.35 * TARGET_SAMPLE_RATE); // 0.35s tail pad (5,600 samples, inside 480ms endpoint)
// Decode window floor. The window spans preroll + speech + tail pad. A shorter
// window widens backwards into the ring (using real preceding audio masked by
// emitFrom, or left-padded with silence at stream start) rather than dropped.
const MIN_UTTERANCE_SAMPLES = Math.round(1.0 * TARGET_SAMPLE_RATE);
const MIN_POST_SPLIT_NEW_SAMPLES = Math.round(0.40 * TARGET_SAMPLE_RATE);
const SPLIT_SEARCH_MIN_SAMPLES = Math.round(4.5 * TARGET_SAMPLE_RATE);
const SPLIT_TRIGGER_SAMPLES = Math.round(7.4 * TARGET_SAMPLE_RATE);
const SPLIT_LEFT_CONTEXT_SAMPLES = Math.round(0.60 * TARGET_SAMPLE_RATE); // 0.60s left context for bidirectional encoder
const MAX_UTTERANCE_SAMPLES = Math.round(8.0 * TARGET_SAMPLE_RATE); // 8.0s hard cap per utterance
const LFR_FRAME_SAMPLES = 160 * 6; // 10ms STFT shift * LFR stride 6 = 960 samples (60ms) per CTC output frame
const DECODE_STEP_MS = 500;
const HOLDBACK_CHARS = 4; // 4 characters holdback for local agreement
const ASR_STOP_TIMEOUT_MS = 2000; // upper bound on awaiting a decode during stop
const RING_BUFFER_SECONDS = 20;
const RING_BUFFER_SAMPLES = RING_BUFFER_SECONDS * TARGET_SAMPLE_RATE;
const ASR_WASM_THREADS = globalThis.crossOriginIsolated
  ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) - 1))
  : 1;

// Engine identity, recorded once: every "it is slow" report needs the thread
// count and isolation state, because 1 thread versus 4 is a 3x difference and
// both are silent in the UI.
DIAG.set("engine.sampleRate", TARGET_SAMPLE_RATE);
DIAG.set("engine.threads", ASR_WASM_THREADS);
DIAG.set("engine.crossOriginIsolated", Boolean(globalThis.crossOriginIsolated));
DIAG.set("engine.decodeStepMs", DECODE_STEP_MS);
DIAG.set("engine.maxWindowS", MAX_UTTERANCE_SAMPLES / TARGET_SAMPLE_RATE);

let session = null;
let intentionalStop = false;
let offscreenState = STATE.IDLE;
let nextSessionId = 1;
let globalOrtChain = Promise.resolve();
let activePcmDrain = Promise.resolve();
let pendingConfigHotwords;
let lastHotwordsRaw;
let cachedHotwordTrie = null;
let ortEnvReady = false;

function withOrtLock(task) {
  const run = globalOrtChain.then(task, task);
  globalOrtChain = run.then(() => {}, () => {});
  return run;
}

function getHotwordTrie(rawHotwords) {
  const normalized = rawHotwords == null ? "" : String(rawHotwords).trim();
  if (!asrTextToId) return null;
  if (normalized === lastHotwordsRaw) return cachedHotwordTrie;
  lastHotwordsRaw = normalized;
  cachedHotwordTrie = normalized ? buildHotwordTrie(normalized, asrTextToId, asrSpaceId) : null;
  return cachedHotwordTrie;
}

function initOrtEnv() {
  if (ortEnvReady) return;
  ortEnvReady = true;
  ort.env.wasm.wasmPaths = chrome.runtime.getURL("lib/");
  ort.env.wasm.numThreads = ASR_WASM_THREADS;
}

function withVadLock(task) {
  return withOrtLock(task);
}

// ─── Silero VAD (Fixed 576-sample layout with 64-sample rolling context) ───
let vadSession = null, vadState = null, vadSr = null, vadContext = null, vadLoaded = false;
let vadInputTensor = null;
const vadInputBuffer = new Float32Array(VAD_CONTEXT_SAMPLES + VAD_FRAME_SAMPLES);
const vadFloatFrame = new Float32Array(VAD_FRAME_SAMPLES);

async function loadVad() {
  if (vadLoaded) return;
  const startedAt = performance.now();
  initOrtEnv();
  vadSession = await ort.InferenceSession.create(
    chrome.runtime.getURL("lib/silero_vad.onnx"), { executionProviders: ["wasm"] }
  );
  resetVadState();
  vadSr = new ort.Tensor("int64", BigInt64Array.from([BigInt(TARGET_SAMPLE_RATE)]), []);
  vadInputTensor = new ort.Tensor("float32", vadInputBuffer, [1, vadInputBuffer.length]);
  vadLoaded = true;
  DIAG.set("vad.loadMs", Math.round(performance.now() - startedAt));
  DIAG.mark("vad", "loaded");
}

function resetVadState() {
  vadState = new ort.Tensor("float32", new Float32Array(2 * 1 * 128), [2, 1, 128]);
  vadContext = new Float32Array(VAD_CONTEXT_SAMPLES);
}

function runVad(float32Audio) {
  if (!vadSession) return Promise.resolve(0);
  return withVadLock(async () => {
    if (!vadSession) return 0;
    vadInputBuffer.set(vadContext, 0);
    vadInputBuffer.set(float32Audio, VAD_CONTEXT_SAMPLES);
    if (!vadInputTensor) {
      vadInputTensor = new ort.Tensor("float32", vadInputBuffer, [1, vadInputBuffer.length]);
    }
    const r = await vadSession.run({
      input: vadInputTensor,
      state: vadState,
      sr: vadSr
    });
    vadState = r.stateN;
    vadContext.set(float32Audio.subarray(float32Audio.length - VAD_CONTEXT_SAMPLES));
    return r.output.data[0];
  });
}

// ─── SenseVoice ONNX Engine ────────────────────────────────────────
let asrSession = null, asrFrontend = null, asrTokenTable = null, asrTokens = null, asrTextToId = null, asrLoaded = false;
let asrSpaceId = -1;
let asrLangTensor = null;
let asrTextNormTensor = null;
const asrLengthBuf = new Int32Array(1);
let asrLengthTensor = null;
const SENSEVOICE_MODEL = "models/sensevoice/model.int8.onnx";
const SENSEVOICE_TOKENS = "models/sensevoice/tokens.txt";
const SENSEVOICE_FRONTEND = "models/sensevoice/frontend.json";

async function loadAsr() {
  if (asrLoaded) return;
  const startedAt = performance.now();
  initOrtEnv();

  const [frontendResp, tokensResp] = await Promise.all([
    fetch(chrome.runtime.getURL(SENSEVOICE_FRONTEND)),
    fetch(chrome.runtime.getURL(SENSEVOICE_TOKENS))
  ]);
  if (!frontendResp.ok || !tokensResp.ok) throw new Error("Unable to load SenseVoice assets");

  asrFrontend = new SenseVoiceFrontend(await frontendResp.json());
  const parsed = parseTokenTable(await tokensResp.text());
  asrTokenTable = parsed;
  asrTokens = parsed.map;
  asrTextToId = parsed.reverse;
  asrSpaceId = parsed.spaceId;
  lastHotwordsRaw = undefined;
  asrLangTensor = new ort.Tensor("int32", Int32Array.of(asrFrontend.language), [1]);
  asrTextNormTensor = new ort.Tensor("int32", Int32Array.of(asrFrontend.textNorm), [1]);
  asrLengthTensor = new ort.Tensor("int32", asrLengthBuf, [1]);

  asrSession = await ort.InferenceSession.create(
    chrome.runtime.getURL(SENSEVOICE_MODEL),
    { executionProviders: ["wasm"], graphOptimizationLevel: "all" }
  );
  asrLoaded = true;
  DIAG.set("asr.model", SENSEVOICE_MODEL);
  DIAG.set("asr.loadMs", Math.round(performance.now() - startedAt));
  DIAG.set("asr.inputs", asrSession.inputNames.join(","));
  DIAG.mark("asr", "session created");
}

async function runAsr(pcm, options = {}) {
  if (!asrSession || !asrFrontend) return null;
  const features = asrFrontend.computeFeatures(pcm, options.cacheKey ?? null);
  if (!features?.frames) return null;

  if (!asrLangTensor || asrLangTensor.data[0] !== asrFrontend.language) {
    asrLangTensor = new ort.Tensor("int32", Int32Array.of(asrFrontend.language), [1]);
  }
  if (!asrTextNormTensor || asrTextNormTensor.data[0] !== asrFrontend.textNorm) {
    asrTextNormTensor = new ort.Tensor("int32", Int32Array.of(asrFrontend.textNorm), [1]);
  }
  asrLengthBuf[0] = features.frames;
  if (!asrLengthTensor) {
    asrLengthTensor = new ort.Tensor("int32", asrLengthBuf, [1]);
  }

  const feeds = {
    x: new ort.Tensor("float32", features.data, [1, features.frames, features.dim]),
    x_length: asrLengthTensor,
    language: asrLangTensor,
    text_norm: asrTextNormTensor
  };
  // Timed inside the lock, so this separates inference cost from time spent
  // queued behind the previous decode. Those are different backlog problems.
  const startedAt = performance.now();
  const result = await asrSession.run(feeds);
  const inferMs = performance.now() - startedAt;
  DIAG.sample("asr.inferMs", inferMs);
  // Window size dominates cost and moves with the scene, so a session mean is
  // only comparable to another session with the same utterance-length mix: two
  // runs on this machine differed by 51% in mean purely from speech density.
  // Bucketing makes each sample attributable, and gives the bench a row with the
  // same window to compare against.
  const windowSec = pcm.length / TARGET_SAMPLE_RATE;
  const bucket = windowSec <= 2 ? "<=2s" : windowSec <= 4 ? "<=4s" : windowSec <= 6 ? "<=6s" : "<=8s";
  DIAG.sample(`asr.inferMs ${bucket}`, inferMs);
  DIAG.set("asr.frames", features.frames);
  DIAG.set("asr.dim", features.dim);
  DIAG.bump("asr.decodes");

  const cur = options.session;
  if (cur) {
    const rtf = inferMs / Math.max(1, windowSec * 1000);
    cur.emaInferMs = cur.emaInferMs == null ? inferMs : (0.7 * cur.emaInferMs + 0.3 * inferMs);
    cur.emaRtf = cur.emaRtf == null ? rtf : (0.7 * cur.emaRtf + 0.3 * rtf);
    if (cur.emaRtf > 0.14) {
      cur.effectiveDecodeStepMs = Math.max(DECODE_STEP_MS, Math.min(1200, Math.round(cur.emaInferMs * 1.4)));
    } else {
      cur.effectiveDecodeStepMs = DECODE_STEP_MS;
    }
    if (cur.emaRtf > 0.22) {
      cur.effectiveSplitTriggerSamples = Math.round(5.5 * TARGET_SAMPLE_RATE);
      cur.effectiveMaxUtteranceSamples = Math.round(6.0 * TARGET_SAMPLE_RATE);
    } else {
      cur.effectiveSplitTriggerSamples = SPLIT_TRIGGER_SAMPLES;
      cur.effectiveMaxUtteranceSamples = MAX_UTTERANCE_SAMPLES;
    }
  }

  const totalOutFrames = result.logits.dims[result.logits.dims.length - 2];
  const prefixFrames = Math.max(0, totalOutFrames - features.frames);
  const skipFrames = options.emitOffsetSamples > 0
    ? Math.round(options.emitOffsetSamples / LFR_FRAME_SAMPLES)
    : 0;
  const decoded = decodeSenseVoice(result.logits, asrTokenTable || asrTokens, {
    prefixFrames,
    skipFrames,
    hotwordTrie: options.hotwordTrie || null,
    withMeta: true
  });
  if (decoded.gated) {
    DIAG.bump("asr.gated");
  }
  if (options.withMeta) return decoded;
  return decoded.text;
}

function createSegmenter() {
  return {
    speechActive: false,
    candidateStart: -1,
    speechRun: 0,
    speechStart: 0,
    anchorStart: 0,
    lastSpeechEnd: 0,
    silenceSamples: 0
  };
}

// ─── Anchored Committer Pipeline ───────────────────────────────────
// Every ASR call is serialized through one module-global promise chain so even
// across rapid Stop -> Start transitions two ORT runs never overlap on `asrSession`.
function withAsrLock(task) {
  return withOrtLock(task);
}

// One telemetry shape for every emission. `audioSamples` is the absolute ring
// position the decode actually covers (the end of speech audio, excluding right pad).
function telemetryFor(current, audioSamples, captureEpoch, asrDurationMs) {
  const droppedSeconds = (current.droppedAudioSamples || 0) / TARGET_SAMPLE_RATE;
  return {
    audioSeconds: Math.round(((audioSamples / TARGET_SAMPLE_RATE) + droppedSeconds) * 100) / 100,
    capturedAt: captureEpoch,
    streamStartEpoch: current.streamStartEpoch || null,
    asrDurationMs,
    wallClock: new Date().toLocaleTimeString()
  };
}

function clearDecodeTimer(u) {
  if (!u?.timer) return;
  clearTimeout(u.timer);
  clearInterval(u.timer);
  u.timer = null;
}

function scheduleNextTick(current, u, delayMs) {
  clearDecodeTimer(u);
  if (!u || u.closed || current.utterance !== u || u.speculativeTask ||
      session !== current || intentionalStop || current.stopping) {
    return;
  }
  u.timer = setTimeout(() => {
    u.timer = null;
    void tickAnchoredUtterance(current);
  }, Math.max(0, Math.round(delayMs)));
}

function scheduleFirstTick(current) {
  const u = current.utterance;
  const scheduledAt = performance.now();
  const readyAt = Math.max(
    u.anchorStart + MIN_UTTERANCE_SAMPLES,
    (u.emitFrom ?? u.anchorStart) + MIN_POST_SPLIT_NEW_SAMPLES
  );
  const minimum = () => readyAt - current.ring.total;

  const waitForMinimum = () => {
    if (u.closed || current.utterance !== u || session !== current || intentionalStop || current.stopping) return;
    const shortfall = minimum();
    if (shortfall > 0) {
      const waitMs = Math.max(1, Math.ceil((shortfall / TARGET_SAMPLE_RATE) * 1000));
      u.timer = setTimeout(waitForMinimum, waitMs);
      return;
    }
    DIAG.set("engine.firstTickDelayMs", Math.round(performance.now() - scheduledAt));
    void tickAnchoredUtterance(current);
  };

  u.timer = setTimeout(waitForMinimum, Math.max(0, Math.round((minimum() / TARGET_SAMPLE_RATE) * 1000)));
}

async function tickAnchoredUtterance(current) {
  const u = current.utterance;
  if (!u || u.isDecoding || u.closed || u.speculativeTask ||
      !asrLoaded || session !== current || intentionalStop || current.stopping) {
    return;
  }

  // Trailing silence well into the tail: avoid starting an interim decode that
  // would queue behind itself right when speculative finalization fires.
  if (current.segmenter.silenceSamples >= INTERIM_SILENCE_SUPPRESS_SAMPLES) {
    scheduleNextTick(current, u, 96);
    return;
  }

  u.isDecoding = true;
  const tickStart = performance.now();
  let res = null;
  try {
    res = await withAsrLock(async () => {
      if (u.closed || u.speculativeTask || session !== current || intentionalStop || current.stopping) {
        return null;
      }
      const now = current.ring.total;
      const decodeStart = u.anchorStart;
      const maxWin = u.maxUtteranceSamples || current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES;
      const windowLen = Math.min(now - decodeStart, maxWin);
      if (windowLen < MIN_UTTERANCE_SAMPLES) return null;

      if (!current.pcmScratch || current.pcmScratch.length < windowLen) {
        current.pcmScratch = new Int16Array(Math.max(windowLen, maxWin));
      }
      const oldest = current.ring.total - current.ring.size;
      const actualStart = Math.max(oldest, decodeStart);
      const actualEnd = Math.min(current.ring.total, decodeStart + windowLen);
      const pcm = current.ring.read(actualStart, actualEnd, current.pcmScratch);
      if (!pcm || pcm.length < MIN_UTTERANCE_SAMPLES) return null;

      const decodedEnd = actualStart + pcm.length;
      const emitOffsetSamples = Math.max(0, (u.emitFrom ?? decodeStart) - actualStart);
      const tAsrStart = performance.now();
      const captureEpoch = Date.now();
      const raw = await runAsr(pcm, {
        emitOffsetSamples,
        cacheKey: `${current.id}:${actualStart}:0`,
        session: current
      });
      const asrDurationMs = Math.round((performance.now() - tAsrStart) * 10) / 10;
      return {
        raw,
        decodeStart: actualStart,
        decodedEnd,
        emitOffsetSamples,
        captureEpoch,
        asrDurationMs
      };
    });
  } catch (err) {
    console.warn("[AnchoredCommitter] Decode error:", err);
  } finally {
    u.isDecoding = false;
  }

  if (res && !u.closed && session === current && !intentionalStop) {
    const text = normalizeTranscript(res.raw);
    if (!isUsableTranscript(text)) {
      if (u.hasEmittedInterim) {
        u.hasEmittedInterim = false;
        await forwardTranscript(current.tabId, {
          action: MSG.TRANSCRIPT_INTERIM,
          lineId: u.lineId,
          text: "",
          tail: "",
          isFinal: false,
          telemetry: telemetryFor(current, res.decodedEnd, res.captureEpoch, res.asrDurationMs)
        });
      }
    } else {
      u.lastCleanInterim = {
        text,
        decodeStart: res.decodeStart,
        decodedEnd: res.decodedEnd,
        emitOffsetSamples: res.emitOffsetSamples,
        captureEpoch: res.captureEpoch,
        asrDurationMs: res.asrDurationMs,
        hotwordTrie: null
      };

      const k = getLongestCommonPrefix(u.prevText, text);
      const upTo = clampSurrogateBoundary(text, Math.min(k, Math.max(0, text.length - HOLDBACK_CHARS)));
      const agreed = getLongestCommonPrefix(text, u.committed);

      let nextCommitted = u.committed;
      let action = MSG.TRANSCRIPT_INTERIM;
      if (upTo > u.committed.length) {
        nextCommitted = text.slice(0, upTo);
        action = MSG.TRANSCRIPT_GROW;
      } else if (agreed < u.committed.length) {
        nextCommitted = text.slice(0, agreed);
        action = MSG.TRANSCRIPT_REVISE;
      }

      const interimTail = text.slice(nextCommitted.length);
      const telemetry = telemetryFor(current, res.decodedEnd, res.captureEpoch, res.asrDurationMs);
      u.hasEmittedInterim = Boolean(interimTail || nextCommitted);

      if (action === MSG.TRANSCRIPT_INTERIM) {
        await forwardTranscript(current.tabId, {
          action,
          lineId: u.lineId,
          text: interimTail,
          tail: interimTail,
          isFinal: false,
          telemetry
        });
      } else {
        u.committed = nextCommitted;
        await forwardTranscript(current.tabId, {
          action,
          lineId: u.lineId,
          text: u.committed,
          tail: interimTail,
          isFinal: false,
          telemetry
        });
      }

      u.prevText = text;
    }
  }

  const elapsed = performance.now() - tickStart;
  const stepMs = current.effectiveDecodeStepMs || DECODE_STEP_MS;
  scheduleNextTick(current, u, stepMs - elapsed);
}

function emitFinalFallback(current, u, audioSamples, captureEpoch, asrDurationMs) {
  if (!u || session !== current || intentionalStop) return Promise.resolve();
  return forwardTranscript(current.tabId, {
    action: MSG.TRANSCRIPT_FINAL,
    lineId: u.lineId,
    text: u.committed || "",
    isFinal: true,
    telemetry: telemetryFor(current, audioSamples, captureEpoch, asrDurationMs)
  });
}

function prepareFinalWindowPlan(current, u, endAbs, isSplit, tailCap = Infinity) {
  const maxWin = u.maxUtteranceSamples || current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES;
  const end = isSplit
    ? Math.min(endAbs, u.anchorStart + maxWin, current.ring.total)
    : Math.min(endAbs + TAIL_PAD_SAMPLES, u.anchorStart + maxWin, tailCap, current.ring.total);
  const telemetryEnd = isSplit ? end : Math.min(endAbs, end);
  const emitFrom = Math.max(u.emitFrom ?? u.anchorStart, current.lastFlushEnd || 0);
  if (end <= emitFrom) {
    return { empty: true, end, telemetryEnd };
  }

  // Widen short windows backwards into real preceding audio aligned to LFR stride
  // so SenseVoice receives >=1s context with exact skipFrames alignment.
  let decodeStart = u.anchorStart;
  if (end - decodeStart < MIN_UTTERANCE_SAMPLES) {
    const targetDecodeStart = Math.max(0, end - MIN_UTTERANCE_SAMPLES);
    if (emitFrom > targetDecodeStart && emitFrom <= end) {
      const backFrames = Math.ceil((emitFrom - targetDecodeStart) / LFR_FRAME_SAMPLES);
      decodeStart = Math.max(0, emitFrom - backFrames * LFR_FRAME_SAMPLES);
    } else {
      decodeStart = targetDecodeStart;
    }
  }

  const oldest = current.ring.total - current.ring.size;
  const readStart = Math.max(oldest, decodeStart);
  const availLen = Math.max(0, end - readStart);
  if (availLen === 0) {
    return { empty: true, end, telemetryEnd };
  }
  const rawPadLeft = availLen < MIN_UTTERANCE_SAMPLES ? MIN_UTTERANCE_SAMPLES - availLen : 0;
  // Round left silence padding up to an exact LFR frame stride so skipFrames
  // never discards real speech samples at the boundary.
  const padLeft = rawPadLeft > 0
    ? Math.ceil(rawPadLeft / LFR_FRAME_SAMPLES) * LFR_FRAME_SAMPLES
    : 0;
  const actualStart = readStart;
  const emitOffsetSamples = padLeft + Math.max(0, emitFrom - actualStart);

  const adopted = (!current.hotwordTrie &&
    u.lastCleanInterim &&
    u.lastCleanInterim.hotwordTrie === null &&
    padLeft === 0 &&
    u.lastCleanInterim.decodeStart === actualStart &&
    u.lastCleanInterim.decodedEnd === end &&
    u.lastCleanInterim.emitOffsetSamples === emitOffsetSamples)
    ? u.lastCleanInterim
    : null;

  return {
    empty: false,
    end,
    telemetryEnd,
    actualStart,
    padLeft,
    emitOffsetSamples,
    adopted,
    cacheKey: `${current.id}:${actualStart}:${padLeft}`
  };
}

function decodeWindowPlan(current, plan, isCancelled) {
  if (plan.empty) {
    return Promise.resolve({ empty: true, end: plan.end, telemetryEnd: plan.telemetryEnd });
  }
  const activeTrie = current.hotwordTrie || null;
  if (plan.adopted && !activeTrie && plan.adopted.hotwordTrie === activeTrie) {
    return Promise.resolve({
      empty: false,
      text: plan.adopted.text,
      end: plan.end,
      telemetryEnd: plan.telemetryEnd,
      captureEpoch: plan.adopted.captureEpoch,
      asrDurationMs: plan.adopted.asrDurationMs,
      hotwordTrie: activeTrie
    });
  }
  const captureEpoch = Date.now();
  return withAsrLock(async () => {
    if (isCancelled && isCancelled()) return null;
    if (!current.pcmScratch || current.pcmScratch.length < MIN_UTTERANCE_SAMPLES) {
      current.pcmScratch = new Int16Array(Math.max(MAX_UTTERANCE_SAMPLES, MIN_UTTERANCE_SAMPLES));
    }
    const rawLen = Math.max(0, plan.end - plan.actualStart);
    if (rawLen === 0) {
      return { empty: true, end: plan.end, telemetryEnd: plan.telemetryEnd };
    }
    let pcm;
    if (plan.padLeft > 0) {
      const rawPcm = current.ring.read(plan.actualStart, plan.end);
      if (!rawPcm || rawPcm.length === 0) {
        return { empty: true, end: plan.end, telemetryEnd: plan.telemetryEnd };
      }
      const padded = new Int16Array(plan.padLeft + rawPcm.length);
      padded.set(rawPcm, plan.padLeft);
      pcm = padded;
    } else {
      if (current.pcmScratch.length < rawLen) {
        current.pcmScratch = new Int16Array(rawLen);
      }
      pcm = current.ring.read(plan.actualStart, plan.end, current.pcmScratch);
      if (!pcm || pcm.length === 0) {
        return { empty: true, end: plan.end, telemetryEnd: plan.telemetryEnd };
      }
    }

    const usedHotwordTrie = current.hotwordTrie || null;
    const tAsrStart = performance.now();
    const resMeta = await runAsr(pcm, {
      emitOffsetSamples: plan.emitOffsetSamples,
      hotwordTrie: usedHotwordTrie,
      cacheKey: plan.cacheKey,
      session: current,
      withMeta: true
    });
    const asrDurationMs = Math.round((performance.now() - tAsrStart) * 10) / 10;
    return {
      empty: false,
      text: normalizeTranscript(resMeta?.text),
      gated: Boolean(resMeta?.gated),
      end: plan.end,
      telemetryEnd: plan.telemetryEnd,
      captureEpoch,
      asrDurationMs,
      hotwordTrie: usedHotwordTrie
    };
  });
}

function startSpeculativeFinal(current, u, endAbs) {
  if (!u || u.closed || u.speculativeTask || !asrLoaded || session !== current || intentionalStop || current.stopping) {
    return;
  }
  clearDecodeTimer(u);
  const plan = prepareFinalWindowPlan(current, u, endAbs, false);
  const mySpecEpoch = ++u.specEpoch;
  u.specTargetEnd = endAbs;
  u.speculativeTask = decodeWindowPlan(
    current,
    plan,
    () => u.specEpoch !== mySpecEpoch || session !== current || intentionalStop || current.stopping
  ).catch(() => null);
}

function flushClosedUtterance(current, u, endAbs, options = {}) {
  if (!u) return Promise.resolve();
  u.closed = true;
  clearDecodeTimer(u);

  const isSplit = Boolean(options.isSplit);
  const tailCap = options.tailCap ?? Infinity;
  if (isSplit && u.speculativeTask) {
    u.specEpoch += 1;
    u.speculativeTask = null;
    u.specTargetEnd = -1;
  }
  return (async () => {
    try {
      let decoded = null;
      if (!isSplit && u.speculativeTask && u.specTargetEnd === endAbs) {
        const spec = await u.speculativeTask;
        if (spec && !spec.empty && spec.hotwordTrie === (current.hotwordTrie || null)) {
          decoded = spec;
        }
      }

      if (!decoded) {
        const plan = prepareFinalWindowPlan(current, u, endAbs, isSplit, tailCap);
        if (plan.empty) {
          current.lastFlushEnd = Math.max(current.lastFlushEnd || 0, plan.end);
          await emitFinalFallback(current, u, plan.telemetryEnd, Date.now(), 0);
          return;
        }
        current.lastFlushEnd = Math.max(current.lastFlushEnd || 0, plan.end);
        decoded = await decodeWindowPlan(
          current,
          plan,
          () => session !== current || intentionalStop
        );
      } else {
        current.lastFlushEnd = Math.max(current.lastFlushEnd || 0, decoded.end);
      }

      if (!decoded || session !== current || intentionalStop) return;
      if (decoded.empty) {
        await emitFinalFallback(current, u, decoded.telemetryEnd, Date.now(), 0);
        return;
      }

      const finalText = decoded.gated
        ? ""
        : (isUsableTranscript(decoded.text) ? decoded.text : u.committed);
      await forwardTranscript(current.tabId, {
        action: MSG.TRANSCRIPT_FINAL,
        lineId: u.lineId,
        text: finalText,
        isFinal: true,
        telemetry: telemetryFor(current, decoded.telemetryEnd, decoded.captureEpoch, decoded.asrDurationMs)
      });
    } catch (err) {
      console.warn("[AnchoredCommitter] Final flush error:", err);
      await emitFinalFallback(current, u, Math.min(endAbs, current.ring.total), Date.now(), 0);
    }
  })();
}

function finishUtterance(current, endAbs, tailCap = Infinity) {
  let u = current.utterance;
  const segmenter = current.segmenter;
  segmenter.speechActive = false;
  segmenter.candidateStart = -1;
  segmenter.speechRun = 0;
  segmenter.silenceSamples = 0;
  // Keep Silero LSTM state warm across pauses; only reset on stream start/stop.
  current.utterance = null;
  if (!u) return Promise.resolve();

  const tasks = [];
  while (u) {
    const maxWin = u.maxUtteranceSamples || current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES;
    if (endAbs <= u.anchorStart + maxWin) {
      tasks.push(flushClosedUtterance(current, u, endAbs, { isSplit: false, tailCap }));
      break;
    }
    const minSearch = u.emitFrom + SPLIT_SEARCH_MIN_SAMPLES;
    const maxSearch = Math.min(endAbs - 2 * VAD_FRAME_SAMPLES, u.anchorStart + maxWin);
    const valley = findBestSplitFrame(u.vadFrames, minSearch, maxSearch);
    let splitEnd = valley
      ? valley.end
      : Math.min(endAbs - VAD_FRAME_SAMPLES, u.anchorStart + maxWin);
    if (splitEnd <= u.emitFrom) {
      splitEnd = Math.min(endAbs, u.anchorStart + maxWin);
    }
    if (splitEnd >= endAbs || splitEnd <= u.emitFrom) {
      tasks.push(flushClosedUtterance(current, u, Math.min(endAbs, u.anchorStart + maxWin), { isSplit: false, tailCap }));
      break;
    }
    const remainingFrames = u.vadFrames.filter((f) => f.start >= splitEnd);
    tasks.push(flushClosedUtterance(current, u, splitEnd, { isSplit: true }));
    const nextDecodeStart = Math.max(0, splitEnd - SPLIT_LEFT_CONTEXT_SAMPLES);
    u = {
      lineId: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      anchorStart: nextDecodeStart,
      emitFrom: splitEnd,
      maxUtteranceSamples: current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES,
      committed: "",
      prevText: "",
      lastCleanInterim: null,
      hasEmittedInterim: false,
      isDecoding: false,
      closed: false,
      timer: null,
      speculativeTask: null,
      specEpoch: 0,
      specTargetEnd: -1,
      vadFrames: remainingFrames
    };
  }
  return tasks.length === 1 ? tasks[0] : Promise.all(tasks);
}

function findBestSplitFrame(vadFrames, minStart, maxEnd) {
  let bestFrame = null;
  let bestScore = Infinity;
  for (let i = 0; i < vadFrames.length; i += 1) {
    const f = vadFrames[i];
    if (f.start < minStart || f.end > maxEnd) continue;
    const score = f.prob * 10 + f.rms;
    if (score < bestScore) {
      bestScore = score;
      bestFrame = f;
    }
  }
  return bestFrame;
}

function splitUtteranceAtValley(current, frameEnd) {
  const u = current.utterance;
  const segmenter = current.segmenter;
  if (!u) return;

  const maxWin = u.maxUtteranceSamples || current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES;
  const minSearch = u.emitFrom + SPLIT_SEARCH_MIN_SAMPLES;
  const maxSearch = Math.min(frameEnd - 2 * VAD_FRAME_SAMPLES, u.anchorStart + maxWin);
  const valley = findBestSplitFrame(u.vadFrames, minSearch, maxSearch);
  const splitEnd = valley
    ? valley.end
    : Math.min(frameEnd, u.anchorStart + maxWin);

  // If the chosen split point sits at or past the end of trailing speech after a
  // real pause (not a momentary breath/plosive dip), finalize instead of opening
  // a phantom silent segment. Cap tail pad to frameEnd so resumed audio isn't consumed.
  if (segmenter.silenceSamples >= SPLIT_FINISH_MIN_SILENCE_SAMPLES && splitEnd >= segmenter.lastSpeechEnd) {
    current.flushTask = finishUtterance(current, segmenter.lastSpeechEnd, frameEnd);
    return;
  }

  const remainingFrames = u.vadFrames.filter((f) => f.start >= splitEnd);
  current.flushTask = flushClosedUtterance(current, u, splitEnd, { isSplit: true });

  const nextDecodeStart = Math.max(0, splitEnd - SPLIT_LEFT_CONTEXT_SAMPLES);
  segmenter.anchorStart = splitEnd;

  current.utterance = {
    lineId: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    anchorStart: nextDecodeStart,
    emitFrom: splitEnd,
    maxUtteranceSamples: current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES,
    committed: "",
    prevText: "",
    lastCleanInterim: null,
    hasEmittedInterim: false,
    isDecoding: false,
    closed: false,
    timer: null,
    speculativeTask: null,
    specEpoch: 0,
    specTargetEnd: -1,
    vadFrames: remainingFrames
  };
  scheduleFirstTick(current);
}

function handleVadFrame(current, probability, rms, frameStart, frameEnd) {
  const segmenter = current.segmenter;

  if (!segmenter.speechActive) {
    if (probability >= VAD_SPEECH_THRESHOLD) {
      if (segmenter.speechRun === 0) segmenter.candidateStart = frameStart;
      segmenter.speechRun += 1;
      if (segmenter.speechRun >= VAD_SPEECH_ONSET_FRAMES) {
        segmenter.speechActive = true;
        segmenter.speechStart = segmenter.candidateStart;
        const rawAnchor = Math.max(0, segmenter.candidateStart - ANCHOR_PREROLL_SAMPLES);
        const emitFrom = Math.max(rawAnchor, current.lastFlushEnd || 0);
        // Never leak left context across an actual endpoint gap; short segments
        // widen cleanly on final flush with emitOffsetSamples masking.
        const decodeStart = emitFrom;
        segmenter.anchorStart = emitFrom;
        segmenter.lastSpeechEnd = frameEnd;
        segmenter.silenceSamples = 0;

        current.utterance = {
          lineId: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          anchorStart: decodeStart,
          emitFrom,
          maxUtteranceSamples: current.effectiveMaxUtteranceSamples || MAX_UTTERANCE_SAMPLES,
          committed: "",
          prevText: "",
          lastCleanInterim: null,
          hasEmittedInterim: false,
          isDecoding: false,
          closed: false,
          timer: null,
          speculativeTask: null,
          specEpoch: 0,
          specTargetEnd: -1,
          vadFrames: [{ start: frameStart, end: frameEnd, prob: probability, rms }]
        };
        scheduleFirstTick(current);
      }
    } else {
      segmenter.speechRun = 0;
      segmenter.candidateStart = -1;
    }
    return;
  }

  const u = current.utterance;
  if (u) {
    u.vadFrames.push({ start: frameStart, end: frameEnd, prob: probability, rms });
  }

  // Speech active: update end and silence
  if (probability >= VAD_CONTINUE_THRESHOLD) {
    segmenter.lastSpeechEnd = frameEnd;
    segmenter.silenceSamples = 0;
    if (u?.speculativeTask) {
      u.specEpoch += 1;
      u.speculativeTask = null;
      u.specTargetEnd = -1;
      scheduleNextTick(current, u, 150);
    }
  } else {
    segmenter.silenceSamples += VAD_FRAME_SAMPLES;
  }

  if (segmenter.silenceSamples >= END_SILENCE_SAMPLES) {
    current.flushTask = finishUtterance(current, segmenter.lastSpeechEnd);
  } else {
    const splitTrigger = current.effectiveSplitTriggerSamples || SPLIT_TRIGGER_SAMPLES;
    const windowAnchor = u ? u.anchorStart : segmenter.anchorStart;
    if (frameEnd - windowAnchor >= splitTrigger) {
      splitUtteranceAtValley(current, frameEnd);
    } else if (u && !u.speculativeTask && segmenter.silenceSamples >= SPECULATIVE_SILENCE_SAMPLES) {
      startSpeculativeFinal(current, u, segmenter.lastSpeechEnd);
    }
  }
}

// Realtime audio must not queue up faster than it is consumed. When VAD is
// slower than realtime, a serialized chain grows without bound — memory bloat
// plus steadily climbing audible lag. Past this many QUEUED chunks (~0.5 s of
// audio at the default 25 ms chunks) the OLDEST queued chunk is dropped:
// stale audio can never reduce lag by being decoded later, and keeping the
// fresh tail preserves the most recent speech for the next decode.
const PCM_MAX_QUEUE_CHUNKS = 48;

function enqueuePcm(current, arrayBuffer) {
  if (session !== current || intentionalStop || current.stopping) return;
  if (current.pcmQueue.length >= PCM_MAX_QUEUE_CHUNKS) {
    current.pcmQueue.shift();
    current.droppedAudioSamples += current.chunkSamples;
    current.pcmDropped += 1;
    if (current.pcmDropped === 1 || current.pcmDropped % 50 === 0) {
      console.warn(
        `[Backpressure] PCM queue full; dropped oldest chunk #${current.pcmDropped}. ` +
        "VAD is not keeping up with realtime capture."
      );
    }
  }
  current.pcmQueue.push(arrayBuffer);
  if (!current.pcmRunning) {
    current.pcmRunning = true;
    const drain = pcmDrain(current);
    activePcmDrain = drain;
    drain.then(async (fatalError) => {
      if (fatalError && session === current && !intentionalStop && !current.stopping) {
        await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
        await reportError("AUDIO_PROCESS_ERROR", fatalError?.message || "Audio processing failed", fatalError?.stack);
      }
    });
  }
}

// Single consumer: chunks leave the queue strictly one at a time, without
// awaiting stopSession inside the tracked drain promise (which would self-wait
// on activePcmDrain during error teardown).
async function pcmDrain(current) {
  let fatalError = null;
  try {
    while (current.pcmQueue.length > 0) {
      const arrayBuffer = current.pcmQueue.shift();
      await processPcmChunk(current, arrayBuffer);
    }
  } catch (error) {
    current.pcmQueue.length = 0;
    fatalError = error;
  } finally {
    current.pcmRunning = false;
  }
  return fatalError;
}

async function processPcmChunk(current, arrayBuffer) {
  if (session !== current || intentionalStop || current.stopping) return;

  if (!current.streamStartEpoch) current.streamStartEpoch = Date.now();

  const int16 = new Int16Array(arrayBuffer);
  current.ring.append(int16);
  DIAG.bump("pcm.chunks");
  DIAG.set("pcm.queueDepth", current.pcmQueue.length);

  const needed = current.vadLen + int16.length;
  if (current.vadBuf.length < needed) {
    const grown = new Int16Array(Math.max(needed, current.vadBuf.length * 2));
    grown.set(current.vadBuf.subarray(0, current.vadLen));
    current.vadBuf = grown;
  }
  current.vadBuf.set(int16, current.vadLen);
  current.vadLen = needed;

  let vadOff = 0;
  try {
    while (current.vadLen - vadOff >= VAD_FRAME_SAMPLES) {
      let sumSq = 0;
      for (let i = 0; i < VAD_FRAME_SAMPLES; i += 1) {
        const s = current.vadBuf[vadOff + i] / 32768;
        vadFloatFrame[i] = s;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / VAD_FRAME_SAMPLES);
      vadOff += VAD_FRAME_SAMPLES;

      let probability;
      if (sumSq === 0) {
        current.zeroSilFrames += 1;
        if (current.zeroSilFrames > VAD_ZERO_SILENCE_HANGOVER && !current.segmenter.speechActive) {
          probability = 0;
        } else {
          probability = await runVad(vadFloatFrame);
        }
      } else {
        current.zeroSilFrames = 0;
        probability = await runVad(vadFloatFrame);
      }
      if (session !== current || intentionalStop || current.stopping) return;

      DIAG.bump(probability >= VAD_SPEECH_THRESHOLD ? "vad.speechFrames" : "vad.idleFrames");
      DIAG.set("vad.lastP", Math.round(probability * 1000) / 1000);

      const frameStart = current.vadAbs;
      current.vadAbs += VAD_FRAME_SAMPLES;
      handleVadFrame(current, probability, rms, frameStart, current.vadAbs);
    }
  } finally {
    const rem = current.vadLen - vadOff;
    if (rem > 0 && vadOff > 0) {
      current.vadBuf.copyWithin(0, vadOff, current.vadLen);
    }
    current.vadLen = rem;
  }
}

// ─── Messaging ──────────────────────────────────────────────────────
function sendMsg(msg) { return chrome.runtime.sendMessage(msg).catch(()=>{}); }
function setState(state) {
  offscreenState = state;
  DIAG.mark("offscreen", `state -> ${state}`);
  return sendMsg({type:MSG.OFFSCREEN_STATE, state});
}
function reportError(code, message, stack = "") {
  DIAG.attachError(code, message, stack);
  return sendMsg({ type: MSG.OFFSCREEN_ERROR, code, message, stack });
}

function getStatus() {
  return {
    ok: true,
    state: offscreenState,
    hasSession: Boolean(session),
    starting: pendingStarts > 0,
    awaitingCapturePicker,
    tabId: session?.tabId || null,
    droppedChunks: session?.pcmDropped || 0
  };
}

const OVERLAY_FAIL_WINDOW_MS = 10000;
const AUDIO_RESUME_RETRIES = 2;
const AUDIO_RESUME_TIMEOUT_MS = 1500;
const AUDIO_RESUME_RETRY_DELAY_MS = 150;
const PCM_WATCHDOG_INTERVAL_MS = 1000;
const PCM_STALL_TIMEOUT_MS = 5000;

function attemptResumeOnce(ctx, timeoutMs, attempt) {
  if (ctx.state === "running") return Promise.resolve(true);
  if (ctx.state === "closed") return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.removeEventListener?.("statechange", onChange);
      resolve(ok);
    };
    const onChange = () => {
      if (ctx.state === "running") finish(true);
      else if (ctx.state === "closed") finish(false);
    };
    const timer = setTimeout(() => finish(ctx.state === "running"), timeoutMs);
    ctx.addEventListener?.("statechange", onChange);
    // Attach rejection handling directly so a late rejection after timeout is never unhandled.
    Promise.resolve()
      .then(() => ctx.resume())
      .then(
        () => {
          if (ctx.state === "running") finish(true);
          else if (ctx.state === "closed") finish(false);
        },
        (err) => {
          if (!done) console.warn(`[AudioContext] resume attempt ${attempt + 1} failed:`, err);
          finish(false);
        }
      );
  });
}

function ensureAudioContextRunning(ctx, current) {
  if (!ctx || session !== current || intentionalStop || current.stopping || ctx.state === "closed") {
    return Promise.resolve(false);
  }
  if (ctx.state === "running") return Promise.resolve(true);
  if (current.resumePromise) return current.resumePromise;

  const task = (async () => {
    for (let attempt = 0; attempt <= AUDIO_RESUME_RETRIES; attempt += 1) {
      if (!ctx || session !== current || intentionalStop || current.stopping || ctx.state === "closed") {
        return false;
      }
      if (ctx.state === "running") return true;
      const ok = await attemptResumeOnce(ctx, AUDIO_RESUME_TIMEOUT_MS, attempt);
      if (ok) {
        current.lastPcmAt = performance.now();
        return true;
      }
      if (attempt < AUDIO_RESUME_RETRIES && ctx.state !== "closed") {
        await new Promise((resolve) => setTimeout(resolve, AUDIO_RESUME_RETRY_DELAY_MS));
      }
    }
    return ctx.state === "running";
  })().finally(() => {
    if (current.resumePromise === task) current.resumePromise = null;
  });
  current.resumePromise = task;
  return task;
}

function stopPcmWatchdog(cur) {
  if (!cur?.pcmWatchdogTimer) return;
  clearInterval(cur.pcmWatchdogTimer);
  cur.pcmWatchdogTimer = null;
}

function startPcmWatchdog(current, audioTrack) {
  stopPcmWatchdog(current);
  current.lastPcmAt = performance.now();
  current.pcmWatchdogTimer = setInterval(async () => {
    if (session !== current || intentionalStop || current.stopping) {
      stopPcmWatchdog(current);
      return;
    }
    if (current.resumePromise || current.audioContext?.state !== "running" || audioTrack?.readyState !== "live") {
      return;
    }
    const stalledMs = performance.now() - (current.lastPcmAt || 0);
    if (stalledMs >= PCM_STALL_TIMEOUT_MS) {
      stopPcmWatchdog(current);
      DIAG.record("audio", "error", `no PCM received for ${Math.round(stalledMs)}ms`);
      await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
      await reportError("AUDIO_STALLED", "Audio capture stopped receiving samples from the browser.");
    }
  }, PCM_WATCHDOG_INTERVAL_MS);
}

async function forwardTranscript(tabId, event) {
  if (!event) return;
  DIAG.addTranscript(event);
  const current = session;
  const resp = await sendMsg({
    type: MSG.OFFSCREEN_TRANSCRIPT,
    tabId,
    event: { ...event, ts: event.ts || Date.now() }
  });
  if (current && session === current && !intentionalStop && !current.stopping) {
    if (resp?.ok) {
      current.overlayFailCount = 0;
      current.overlayFailSince = null;
      current.overlayLastFailAt = null;
    } else {
      const now = performance.now();
      // Reset the outage window if the previous failure was older than the window
      // so a single transient hiccup after recovery/silence doesn't abort immediately.
      if (current.overlayFailSince === null ||
          (current.overlayLastFailAt !== null && now - current.overlayLastFailAt > OVERLAY_FAIL_WINDOW_MS)) {
        current.overlayFailSince = now;
        current.overlayFailCount = 0;
      }
      current.overlayLastFailAt = now;
      const reason = resp?.error || "no response from service worker";
      if (event.action === MSG.TRANSCRIPT_FINAL) {
        current.overlayFailCount = (current.overlayFailCount || 0) + 1;
        DIAG.record("offscreen", "warn", `final delivery failed (${current.overlayFailCount}): ${reason}`);
      }
      const outageMs = now - current.overlayFailSince;
      if (outageMs >= OVERLAY_FAIL_WINDOW_MS) {
        await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
        await reportError("OVERLAY_UNAVAILABLE", reason);
      }
    }
  }
}

// ─── Session lifecycle ──────────────────────────────────────────────
async function disposeSessionResources(cur) {
  clearDecodeTimer(cur.utterance);
  stopPcmWatchdog(cur);
  try { cur.workletNode?.port?.close(); cur.sourceNode?.disconnect();
    cur.workletNode?.disconnect(); cur.silenceNode?.disconnect(); } catch{}
  try { if(cur.audioContext?.state!=="closed") await cur.audioContext.close(); } catch{}
  for(const t of cur.displayStream?.getTracks()||[]) t.stop();
}

let startInFlight = null;
let stopInFlight = null;
let startRequestId = 0;
let pendingStarts = 0;
let sessionEpoch = 0;
let awaitingCapturePicker = false;
let stopRequestedDuringPicker = false;

async function stopSession(options = {}) {
  // Bump first, before any await or the null-session early return: this is
  // what an in-flight startSession() keys on.
  sessionEpoch += 1;
  if (stopInFlight) {
    await stopInFlight;
    return;
  }

  const runStop = (async () => {
    const finalState = options.finalState || STATE.IDLE;
    const silentFinalState = Boolean(options.silentFinalState);
    if (!session) {
      if (!silentFinalState && awaitingCapturePicker) {
        stopRequestedDuringPicker = true;
        if (offscreenState !== STATE.STOPPING) {
          await setState(STATE.STOPPING);
        }
        return;
      }
      offscreenState = finalState;
      if (!silentFinalState) await setState(finalState);
      return;
    }

    const cur = session;
    cur.stopping = true;
    // Never overwrite STATE.ERROR with STATE.STOPPING on an error shutdown.
    if (finalState === STATE.IDLE) {
      await setState(STATE.STOPPING);
    }

    const bounded = (task) => Promise.race([
      task.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, ASR_STOP_TIMEOUT_MS))
    ]);

    if (cur.flushTask) {
      await bounded(cur.flushTask);
      cur.flushTask = null;
    }

    if (finalState === STATE.IDLE && cur.segmenter?.speechActive) {
      await bounded(finishUtterance(cur, cur.ring.total));
    }

    intentionalStop = true;
    await bounded(activePcmDrain);
    await disposeSessionResources(cur);
    if (session === cur) session = null;
    await sendMsg({ type: MSG.OFFSCREEN_CLEAR_INTERIM, tabId: cur.tabId });
    offscreenState = finalState;
    if (!silentFinalState) await setState(finalState);
  })();

  stopInFlight = runStop;
  try {
    await runStop;
  } finally {
    if (stopInFlight === runStop) stopInFlight = null;
  }
}

async function startSession(tabId, config) {
  const requestId = ++startRequestId;
  pendingStarts += 1;
  sessionEpoch += 1;

  try {
    if (startInFlight) {
      await startInFlight.catch(() => {});
    }
    if (requestId !== startRequestId) return;
    if (stopInFlight) {
      await stopInFlight.catch(() => {});
    }
    if (requestId !== startRequestId) return;

    const runStart = (async () => {
      if (session) await stopSession();
      if (requestId !== startRequestId) return;

      intentionalStop = false;
      pendingConfigHotwords = config?.hotwords;
      DIAG.clearError();
      const myEpoch = sessionEpoch;
      const epochAbort = new Error("STOP_DURING_START");
      epochAbort.epochAbort = true;

      let displayStream = null, audioContext = null, workletNode = null, sourceNode = null, silenceNode = null;
      try {
        await boundedWait(activePcmDrain);
        if (sessionEpoch !== myEpoch) throw epochAbort;

        await setState(STATE.LOADING_VAD);
        initOrtEnv();
        const vadTask = withVadLock(async () => {
          await loadVad();
          resetVadState();
        });
        const asrTask = loadAsr();
        asrTask.catch(() => {});
        audioContext = new AudioContext();
        const workletTask = audioContext.audioWorklet.addModule(chrome.runtime.getURL("audio-worklet.js"));
        workletTask.catch(() => {});

        await vadTask;
        if (sessionEpoch !== myEpoch) throw epochAbort;

        if (!asrLoaded) await setState(STATE.LOADING_MODEL);
        await Promise.all([asrTask, workletTask]);
        if (sessionEpoch !== myEpoch) throw epochAbort;

        await setState(STATE.AWAITING_CAPTURE_PERMISSION);
        if (sessionEpoch !== myEpoch) throw epochAbort;

        awaitingCapturePicker = true;
        try {
          displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: { displaySurface: "browser" },
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            selfBrowserSurface: "exclude", systemAudio: "include", surfaceSwitching: "include"
          });
        } finally {
          awaitingCapturePicker = false;
        }
        if (sessionEpoch !== myEpoch) {
          displayStream.getTracks().forEach((t) => t.stop());
          throw epochAbort;
        }

        const [audioTrack] = displayStream.getAudioTracks();
        const [videoTrack] = displayStream.getVideoTracks();
        const extId = chrome.runtime?.id || "";
        const trackLabels = `${videoTrack?.label} ${audioTrack?.label}`;
        if ((extId && trackLabels.includes(`chrome-extension://${extId}`)) ||
            (videoTrack?.label === "Live subtitle audio worker" && /chrome-extension/i.test(trackLabels))) {
          displayStream.getTracks().forEach((t) => t.stop());
          await reportError("WRONG_CAPTURE_SOURCE", "Choose the tab you want subtitled");
          return;
        }
        // Release video capture immediately after inspecting label so the compositor stops encoding video.
        if (videoTrack) {
          videoTrack.stop();
        }
        if (!audioTrack) {
          displayStream.getTracks().forEach((t) => t.stop());
          await reportError("NO_AUDIO_TRACK", "No shared audio");
          return;
        }

        await setState(STATE.CAPTURING);
        if (sessionEpoch !== myEpoch) throw epochAbort;

        let trackEnded = audioTrack.readyState === "ended";
        const captureStream = new MediaStream([audioTrack]);
        sourceNode = audioContext.createMediaStreamSource(captureStream);
        workletNode = new AudioWorkletNode(audioContext, "pcm-capture-processor", {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          processorOptions: {
            targetSampleRate: TARGET_SAMPLE_RATE, chunkMs: config.chunkMs || 25
          }
        });
        silenceNode = audioContext.createGain(); silenceNode.gain.value = 0;
        sourceNode.connect(workletNode); workletNode.connect(silenceNode);
        silenceNode.connect(audioContext.destination);

        const chunkSamples = Math.max(160, Math.round(TARGET_SAMPLE_RATE * (config.chunkMs || DEFAULTS.chunkMs) / 1000));
        const activeHotwords = pendingConfigHotwords !== undefined ? pendingConfigHotwords : config?.hotwords;
        session = {
          id: nextSessionId++,
          tabId, config, displayStream, captureStream, audioContext, sourceNode, workletNode, silenceNode,
          ring: createRingBuffer(RING_BUFFER_SAMPLES),
          segmenter: createSegmenter(),
          vadBuf: new Int16Array(Math.max(VAD_FRAME_SAMPLES * 4, chunkSamples * 2)),
          vadLen: 0,
          vadAbs: 0,
          zeroSilFrames: 0,
          pcmScratch: null,
          pcmQueue: [],
          pcmRunning: false,
          pcmDropped: 0,
          droppedAudioSamples: 0,
          chunkSamples,
          streamStartEpoch: 0,
          emaInferMs: null,
          emaRtf: null,
          effectiveDecodeStepMs: DECODE_STEP_MS,
          effectiveSplitTriggerSamples: SPLIT_TRIGGER_SAMPLES,
          effectiveMaxUtteranceSamples: MAX_UTTERANCE_SAMPLES,
          hotwordTrie: getHotwordTrie(activeHotwords),
          utterance: null,
          flushTask: null,
          lastFlushEnd: 0,
          overlayFailCount: 0,
          overlayFailSince: null,
          overlayLastFailAt: null,
          resumePromise: null,
          lastPcmAt: performance.now(),
          pcmWatchdogTimer: null,
          stopping: false
        };
        const current = session;
        DIAG.set("session.chunkMs", config.chunkMs || 25);

        audioTrack.addEventListener("ended", () => {
          trackEnded = true;
          if (session === current && !intentionalStop) stopSession();
        });
        audioContext.addEventListener("statechange", () => {
          if (session === current && !intentionalStop && !current.stopping && !current.resumePromise &&
              (audioContext.state === "suspended" || audioContext.state === "interrupted")) {
            DIAG.mark("audio", `context ${audioContext.state}; resuming`);
            ensureAudioContextRunning(audioContext, current)
              .catch(() => false)
              .then(async (running) => {
                if (!running && session === current && !intentionalStop && !current.stopping) {
                  await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
                  await reportError("AUDIO_SUSPENDED", "Audio capture was suspended by the browser.");
                }
              });
          }
        });
        workletNode.port.onmessage = (e) => {
          if (e.data?.type !== MSG.PCM_CHUNK || session !== current) return;
          current.lastPcmAt = performance.now();
          enqueuePcm(current, e.data.buffer);
        };

        if (trackEnded || audioTrack.readyState === "ended" || sessionEpoch !== myEpoch || session !== current || current.stopping) {
          await stopSession();
          return;
        }

        // Confirm AudioContext is actually running before reporting LISTENING.
        if (current.audioContext.state !== "running") {
          const running = await ensureAudioContextRunning(current.audioContext, current);
          if (sessionEpoch !== myEpoch || session !== current || current.stopping) {
            return;
          }
          if (!running) {
            await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
            await reportError("AUDIO_SUSPENDED", "Audio capture was suspended by the browser.");
            return;
          }
        }

        startPcmWatchdog(current, audioTrack);
        await setState(STATE.LISTENING);
      } catch (err) {
        if (!session) await disposeSessionResources({ displayStream, audioContext, workletNode, sourceNode, silenceNode });
        if (err?.epochAbort || sessionEpoch !== myEpoch) {
          return;
        }
        await stopSession({ finalState: STATE.ERROR, silentFinalState: true });
        if (err?.name === "NotAllowedError") { await reportError("CAPTURE_DENIED", "Permission denied", err?.stack); return; }
        if (err?.name === "NotFoundError") { await reportError("NO_AUDIO_TRACK", "No shared audio", err?.stack); return; }
        await reportError("START_FAILED", err?.message || "Unable to start", err?.stack);
      }
    })();

    startInFlight = runStart;
    try {
      await runStart;
    } finally {
      if (startInFlight === runStart) startInFlight = null;
    }
  } finally {
    pendingStarts -= 1;
    if (pendingStarts === 0 && stopRequestedDuringPicker && !session) {
      stopRequestedDuringPicker = false;
      if (offscreenState !== STATE.IDLE && offscreenState !== STATE.ERROR) {
        await setState(STATE.IDLE);
      }
    }
  }
}

function boundedWait(promise) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, ASR_STOP_TIMEOUT_MS))
  ]);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (chrome.runtime?.id && sender?.id !== chrome.runtime.id) return false;
  if (msg?.target !== "offscreen") return false;
  if (msg.type === MSG.START) {
    if (awaitingCapturePicker) {
      sendResponse({ ok: false, error: "A capture picker is already open. Finish or cancel it first." });
      return false;
    }
    startSession(msg.tabId, msg.config);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === MSG.STOP) {
    // External Stop must invalidate any queued Start waiting on startInFlight
    // (internal stopSession() calls inside startSession must not bump this).
    startRequestId += 1;
    stopSession()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Stop failed" }));
    return true;
  }
  if (msg.type === MSG.APPLY_SETTINGS) {
    if (msg.config && "hotwords" in msg.config) {
      pendingConfigHotwords = msg.config.hotwords;
      if (session) {
        const prevTrie = session.hotwordTrie || null;
        const nextTrie = getHotwordTrie(msg.config.hotwords);
        session.hotwordTrie = nextTrie;
        if (prevTrie !== (nextTrie || null) && session.utterance?.speculativeTask) {
          session.utterance.specEpoch += 1;
          session.utterance.speculativeTask = null;
          session.utterance.specTargetEnd = -1;
        }
      }
    }
    sendResponse({ ok: true });
    return false;
  }
  if(msg.type===MSG.GET_STATUS) { sendResponse(getStatus()); return false; }
  if(msg.type===MSG.GET_DIAGNOSTICS) {
    sendResponse({ok:true, snapshot: DIAG.snapshot(), status: getStatus()});
    return false;
  }
  sendResponse({ok:false, error:"Unknown message type"}); return false;
});
