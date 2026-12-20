import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "..");

const LIVE_SUBS = require(path.join(repoRoot, "constants.js"));
const LIVE_CORE = {
  ...require(path.join(repoRoot, "core/ring-buffer.js")),
  ...require(path.join(repoRoot, "core/transcript-text.js")),
  ...require(path.join(repoRoot, "core/ctc-decoder.js")),
  ...require(path.join(repoRoot, "core/segmenter.js"))
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createDiagStub() {
  return {
    bootId: "test-boot",
    install() {}, set() {}, bump() {}, sample() {}, mark() {}, record() {},
    addTranscript() {}, attachError() {}, clearError() {}, snapshot() { return {}; }
  };
}

function createOffscreenHarness(options = {}) {
  const states = [];
  const stateMsgs = [];
  const errors = [];
  const events = [];
  const audioContexts = [];
  let messageListener = null;
  let pickerCalls = 0;
  let nowMs = 1000;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => nowMs },
    Date, Math, Float32Array, Int16Array, Int32Array, BigInt64Array, BigInt,
    ArrayBuffer, Uint8Array, Map, Set, Promise, Error,
    LIVE_SUBS, LIVE_CORE, LIVE_DIAG: createDiagStub(),
    ort: {
      env: { wasm: {} },
      Tensor: class Tensor { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; } },
      InferenceSession: {
        async create() {
          if (options.vadGate) await options.vadGate.promise;
          return {
            inputNames: ["x"],
            async run() {
              return {
                output: { data: Float32Array.of(0.9) },
                stateN: { data: new Float32Array(256) },
                logits: { dims: [1, 10, 5], data: new Float32Array(50) }
              };
            }
          };
        }
      }
    },
    SenseVoiceFrontend: class {
      constructor() { this.language = 0; this.textNorm = 0; }
      computeFeatures(pcm) {
        return { data: new Float32Array(10), frames: Math.max(1, Math.floor(pcm.length / 960)), dim: 1 };
      }
    },
    AudioContext: class MockAudioContext {
      constructor() {
        this.state = options.audioContextFactory ? options.audioContextFactory(audioContexts.length) : "running";
        this.destination = {};
        this.listeners = new Set();
        this.audioWorklet = { async addModule() {} };
        this.resumeCalls = 0;
        audioContexts.push(this);
      }
      addEventListener(ev, fn) { if (ev === "statechange") this.listeners.add(fn); }
      removeEventListener(ev, fn) { if (ev === "statechange") this.listeners.delete(fn); }
      emitStateChange(next) {
        this.state = next;
        for (const fn of [...this.listeners]) fn();
      }
      resume() {
        this.resumeCalls += 1;
        if (options.onResume) return options.onResume(this, this.resumeCalls);
        this.emitStateChange("running");
        return Promise.resolve();
      }
      async close() { this.state = "closed"; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    },
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; }
      connect() {} disconnect() {}
    },
    MediaStream: class {
      constructor(tracks = []) { this._tracks = tracks; }
      getTracks() { return this._tracks; }
      getAudioTracks() { return this._tracks.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this._tracks.filter((t) => t.kind === "video"); }
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({}),
      text: async () => "<blank> 0\nあ 1\nい 2\n<|Speech|> 3\n"
    }),
    navigator: {
      hardwareConcurrency: 4,
      mediaDevices: {
        getDisplayMedia: () => {
          pickerCalls += 1;
          if (options.pickerGate) return options.pickerGate.promise;
          const track = {
            kind: "audio", label: "Tab Audio", readyState: "live", stopped: false,
            stop() { this.stopped = true; this.readyState = "ended"; }, addEventListener() {}
          };
          return Promise.resolve(new sandbox.MediaStream([track]));
        }
      }
    },
    chrome: {
      runtime: {
        id: "ext-test-id",
        getURL: (p) => `chrome-extension://ext-test-id/${p}`,
        onMessage: { addListener(fn) { messageListener = fn; } },
        sendMessage: async (msg) => {
          if (msg.type === LIVE_SUBS.MSG.OFFSCREEN_STATE) {
            states.push(msg.state);
            stateMsgs.push(msg);
          }
          if (msg.type === LIVE_SUBS.MSG.OFFSCREEN_ERROR) errors.push(msg);
          if (msg.type === LIVE_SUBS.MSG.OFFSCREEN_TRANSCRIPT) {
            events.push(msg.event);
            if (options.onTranscript) return options.onTranscript(msg);
          }
          return { ok: true };
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const src = fs.readFileSync(path.join(repoRoot, "offscreen.js"), "utf8");
  const context = vm.createContext(sandbox);
  vm.runInContext(src, context, { filename: "offscreen.js" });

  return {
    sandbox, states, stateMsgs, errors, events, audioContexts,
    getPickerCalls: () => pickerCalls,
    setNow: (ms) => { nowMs = ms; },
    getUnhandled: () => unhandled,
    cleanup() {
      vm.runInContext("if (session) stopPcmWatchdog(session);", context);
      process.off("unhandledRejection", onUnhandled);
    },
    sendMessage(msg) {
      return new Promise((resolve) => {
        let responded = false;
        const ret = messageListener(msg, { id: "ext-test-id" }, (r) => { responded = true; resolve(r); });
        if (!ret && !responded) resolve(undefined);
      });
    },
    eval: (code) => vm.runInContext(code, context)
  };
}

function createSwHarness(options = {}) {
  let messageListener = null;
  const sessionStore = options.initialSessionStore ? { ...options.initialSessionStore } : {};
  const broadcasts = [];
  const tabMessages = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, Date, Math, Promise, Error, Number, Boolean, Array,
    LIVE_SUBS, LIVE_DIAG: createDiagStub(),
    chrome: {
      storage: {
        session: {
          get: async (keys) => {
            if (typeof keys === "string") return { [keys]: sessionStore[keys] };
            const out = {};
            for (const k of keys) if (k in sessionStore) out[k] = sessionStore[k];
            return out;
          },
          set: async (obj) => { Object.assign(sessionStore, obj); },
          remove: async (k) => { delete sessionStore[k]; }
        }
      },
      alarms: { create() {}, clear: async () => {}, onAlarm: { addListener() {} } },
      offscreen: { createDocument: async () => {}, closeDocument: async () => {}, Reason: { DISPLAY_MEDIA: "DISPLAY_MEDIA" } },
      scripting: { insertCSS: async () => {}, executeScript: async () => {} },
      tabs: {
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
        sendMessage: async (tabId, msg) => {
          tabMessages.push({ tabId, msg });
          if (options.onTabMessage) return options.onTabMessage(tabId, msg);
          return { ok: true, rendered: true, dismissed: false };
        }
      },
      runtime: {
        id: "ext-test-id",
        getURL: (p) => `chrome-extension://ext-test-id/${p}`,
        getContexts: async () => (options.hasOffscreen ?? true) ? [{}] : [],
        onMessage: { addListener(fn) { messageListener = fn; } },
        sendMessage: async (msg) => {
          broadcasts.push(msg);
          if (msg.target === "offscreen" && msg.type === LIVE_SUBS.MSG.GET_STATUS && options.getOffscreenStatus) {
            return options.getOffscreenStatus();
          }
          return { ok: true };
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  let src = fs.readFileSync(path.join(repoRoot, "service_worker.js"), "utf8");
  src = src.replace(/^import\s+["'][^"']+["'];?\s*$/gm, "");
  const context = vm.createContext(sandbox);
  vm.runInContext(src, context, { filename: "service_worker.js" });
  return {
    sessionStore, broadcasts, tabMessages,
    sendMessage: (msg) => new Promise((resolve) => messageListener(msg, { id: "ext-test-id" }, resolve)),
    eval: (code) => vm.runInContext(code, context)
  };
}

test("Start -> Stop -> Start -> Stop behind gated VAD load never opens picker", async () => {
  const vadGate = deferred();
  const off = createOffscreenHarness({ vadGate });
  try {
    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.START, tabId: 1, config: { chunkMs: 25 } });
    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.STOP });
    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.START, tabId: 1, config: { chunkMs: 25 } });
    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.STOP });
    vadGate.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(off.getPickerCalls(), 0);
    assert.equal(off.eval("session"), null);
    assert.equal(off.eval("offscreenState"), LIVE_SUBS.STATE.IDLE);
  } finally {
    off.cleanup();
  }
});

test("Stop during gated capture picker stays stopping, blocks second Start, and returns idle on resolve", async () => {
  const pickerGate = deferred();
  const off = createOffscreenHarness({ pickerGate });
  try {
    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.START, tabId: 1, config: { chunkMs: 25 } });
    for (let i = 0; i < 50 && off.getPickerCalls() === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(off.getPickerCalls(), 1);

    await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.STOP });
    const status = await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.GET_STATUS });
    assert.equal(status.state, LIVE_SUBS.STATE.STOPPING);
    assert.equal(status.awaitingCapturePicker, true);

    const sw = createSwHarness({ getOffscreenStatus: () => status });
    const swStart2 = await sw.sendMessage({
      type: LIVE_SUBS.MSG.START_SESSION,
      tabId: 1,
      config: { lines: 2, fontSize: 20, opacity: 0.6, showInterim: true, chunkMs: 25 }
    });
    assert.equal(swStart2.ok, false);
    const offStart2 = await off.sendMessage({ target: "offscreen", type: LIVE_SUBS.MSG.START, tabId: 1, config: { chunkMs: 25 } });
    assert.equal(offStart2.ok, false);

    const track = { kind: "audio", label: "Tab Audio", readyState: "live", stopped: false, stop() { this.stopped = true; this.readyState = "ended"; }, addEventListener() {} };
    pickerGate.resolve(new off.sandbox.MediaStream([track]));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(track.stopped, true);
    assert.equal(off.getPickerCalls(), 1);
    assert.equal(off.eval("offscreenState"), LIVE_SUBS.STATE.IDLE);
    assert.equal(off.eval("session"), null);
    assert.equal(off.errors.length, 0);
  } finally {
    off.cleanup();
  }
});

test("Audio recovery: resumePromise dedupe, late rejection swallowed, and 1-attempt graph rebuild", async () => {
  const off = createOffscreenHarness({
    onResume: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late boom")), 50))
  });
  try {
    off.sandbox.__ctx = {
      state: "suspended",
      addEventListener() {},
      removeEventListener() {},
      resume: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late boom")), 50))
    };
    const ok = await off.eval("attemptResumeOnce(globalThis.__ctx, 15, 0)");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ok, false);
    assert.equal(off.getUnhandled().length, 0);

    // Test bounded graph rebuild when PCM stalls on live track
    const oldCtx = new off.sandbox.AudioContext();
    const liveTrack = { kind: "audio", readyState: "live", stopped: false, stop() { this.stopped = true; this.readyState = "ended"; } };
    off.sandbox.__track = liveTrack;
    off.sandbox.__oldCtx = oldCtx;
    off.eval(`
      session = {
        id: 1, tabId: 1, config: { chunkMs: 25 },
        audioContext: globalThis.__oldCtx,
        sourceNode: { disconnect() {} },
        workletNode: { port: { close() {} }, disconnect() {} },
        silenceNode: { disconnect() {} },
        displayStream: { getTracks: () => [globalThis.__track] },
        resumePromise: null, recoveringAudio: false, audioRebuilt: false,
        overlayDegraded: false, lastPcmAt: 1000, pcmWatchdogTimer: null, stopping: false
      };
    `);
    const rebuilt = await off.eval("rebuildAudioGraph(session, globalThis.__track)");
    assert.equal(rebuilt, true);
    assert.equal(oldCtx.state, "closed");
    assert.equal(off.eval("session.audioRebuilt"), true);
    assert.equal(off.eval("session.audioContext.state"), "running");
    assert.ok(off.stateMsgs.some((m) => /recovering/i.test(m.warning || "")));
    assert.equal(off.stateMsgs.at(-1).warning, "");

    // Second rebuild is refused (bounded to 1 per session)
    const rebuilt2 = await off.eval("rebuildAudioGraph(session, globalThis.__track)");
    assert.equal(rebuilt2, false);
  } finally {
    off.cleanup();
  }
});

test("Overlay outage enters non-terminal degraded warning and recovers without killing session", async () => {
  let fail = true;
  const off = createOffscreenHarness({
    onTranscript: async () => (fail ? { ok: false, error: "tab blocked" } : { ok: true })
  });
  try {
    off.eval(`
      session = {
        id: 1, tabId: 1, stopping: false, recoveringAudio: false,
        overlayFailCount: 0, overlayFailSince: null, overlayLastFailAt: null, overlayDegraded: false
      };
    `);
    off.setNow(1000);
    await off.eval(`forwardTranscript(1, { action: "FINAL", lineId: "l1", text: "a", isFinal: true })`);
    off.setNow(12000); // >10s gap resets window (no false kill on stale gap)
    await off.eval(`forwardTranscript(1, { action: "FINAL", lineId: "l2", text: "b", isFinal: true })`);
    assert.equal(off.eval("session.overlayDegraded"), false);

    off.setNow(17000);
    await off.eval(`forwardTranscript(1, { action: "INTERIM", lineId: "l3", text: "c", isFinal: false })`);
    off.setNow(22500); // continuous >= 10s outage -> degraded warning, NOT error!
    await off.eval(`forwardTranscript(1, { action: "FINAL", lineId: "l4", text: "d", isFinal: true })`);
    assert.equal(off.errors.length, 0);
    assert.ok(off.eval("session"), "session must stay alive while overlay is degraded");
    assert.equal(off.eval("session.overlayDegraded"), true);
    assert.ok(/overlay unavailable/i.test(off.stateMsgs.at(-1).warning || ""));

    // Tab recovers -> warning clears automatically
    fail = false;
    await off.eval(`forwardTranscript(1, { action: "FINAL", lineId: "l5", text: "e", isFinal: true })`);
    assert.equal(off.eval("session.overlayDegraded"), false);
    assert.equal(off.stateMsgs.at(-1).warning, "");
  } finally {
    off.cleanup();
  }
});

test("SW persists pendingFinals across restart, respects rendered/dismissed ack, and serializes FIFO delivery", async () => {
  const delivered = [];
  let releaseF2 = null;
  const f2Started = deferred();
  const sw1 = createSwHarness({
    onTabMessage: async (_tabId, msg) => {
      if (msg.text === "FAIL") return { ok: true, rendered: false, dismissed: false };
      if (msg.text === "DISMISSED") return { ok: true, rendered: false, dismissed: true };
      if (msg.text === "F2") {
        f2Started.resolve();
        await new Promise((r) => { releaseF2 = r; });
      }
      delivered.push(msg.text);
      return { ok: true, rendered: true, dismissed: false };
    }
  });

  // Unrendered non-dismissed response fails and persists to storage.session
  const failRes = await sw1.sendMessage({
    type: LIVE_SUBS.MSG.OFFSCREEN_TRANSCRIPT,
    tabId: 1,
    event: { action: "FINAL", lineId: "f1", text: "FAIL", isFinal: true }
  });
  assert.equal(failRes.ok, false);
  assert.equal(sw1.sessionStore[LIVE_SUBS.STORAGE_KEYS.SW_PENDING_FINALS].length, 1);

  // Dismissed response succeeds (intentional hide is not an outage)
  const swDismiss = createSwHarness({
    onTabMessage: async () => ({ ok: true, rendered: false, dismissed: true })
  });
  const disRes = await swDismiss.sendMessage({
    type: LIVE_SUBS.MSG.OFFSCREEN_TRANSCRIPT,
    tabId: 1,
    event: { action: "FINAL", lineId: "d1", text: "DISMISSED", isFinal: true }
  });
  assert.equal(disRes.ok, true);

  // Simulated SW restart hydrates pendingFinals and drains in strict FIFO order
  const sw2 = createSwHarness({
    initialSessionStore: {
      [LIVE_SUBS.STORAGE_KEYS.SW_STATE]: LIVE_SUBS.STATE.LISTENING,
      [LIVE_SUBS.STORAGE_KEYS.SW_TAB_ID]: 1,
      [LIVE_SUBS.STORAGE_KEYS.SW_PENDING_FINALS]: [
        { tabId: 1, event: { action: "FINAL", lineId: "l1", text: "F1", isFinal: true } }
      ]
    },
    onTabMessage: async (_tabId, msg) => {
      if (msg.text === "F2") {
        f2Started.resolve();
        await new Promise((r) => { releaseF2 = r; });
      }
      delivered.push(msg.text);
      return { ok: true, rendered: true, dismissed: false };
    }
  });
  const p2 = sw2.sendMessage({
    type: LIVE_SUBS.MSG.OFFSCREEN_TRANSCRIPT,
    tabId: 1,
    event: { action: "FINAL", lineId: "l2", text: "F2", isFinal: true }
  });
  await f2Started.promise;
  const p3 = sw2.sendMessage({
    type: LIVE_SUBS.MSG.OFFSCREEN_TRANSCRIPT,
    tabId: 1,
    event: { action: "FINAL", lineId: "l3", text: "F3", isFinal: true }
  });
  await new Promise((r) => setTimeout(r, 15));
  releaseF2();
  await Promise.all([p2, p3]);
  assert.deepEqual(delivered, ["F1", "F2", "F3"]);
  assert.equal(sw2.sessionStore[LIVE_SUBS.STORAGE_KEYS.SW_PENDING_FINALS], undefined);
});
