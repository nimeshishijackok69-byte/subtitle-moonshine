import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "..");

const {
  createSegmenter,
  createUtteranceState,
  planSplit,
  planFinishChunks,
  planFinalWindow,
  stepSegmenter
} = require(path.join(repoRoot, "core/segmenter.js"));

const SR = 16000;
const VAD_FRAME = 512;
const LFR_FRAME = 960;

function makeCfg(overrides = {}) {
  return {
    vadFrameSamples: VAD_FRAME,
    speechThreshold: 0.25,
    continueThreshold: 0.20,
    speechOnsetFrames: 3,
    endSilenceSamples: 15 * VAD_FRAME,
    speculativeSilenceSamples: 11 * VAD_FRAME,
    anchorPrerollSamples: Math.round(0.40 * SR),
    tailPadSamples: Math.round(0.35 * SR),
    minUtteranceSamples: Math.round(1.0 * SR),
    splitSearchMinSamples: Math.round(4.5 * SR),
    splitTriggerSamples: Math.round(7.4 * SR),
    splitLeftContextSamples: Math.round(0.60 * SR),
    splitFinishMinSilenceSamples: 6 * VAD_FRAME,
    maxUtteranceSamples: Math.round(8.0 * SR),
    lfrFrameSamples: LFR_FRAME,
    effectiveSplitTriggerSamples: Math.round(7.4 * SR),
    effectiveMaxUtteranceSamples: Math.round(8.0 * SR),
    lastFlushEnd: 0,
    ...overrides
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: planFinishChunks covers full span with every chunk <= maxWin", () => {
  const rand = mulberry32(42);
  let seq = 0;
  for (let trial = 0; trial < 200; trial += 1) {
    const startMax = rand() < 0.5 ? Math.round(6.0 * SR) : Math.round(8.0 * SR);
    const nextMax = rand() < 0.5 ? Math.round(6.0 * SR) : Math.round(8.0 * SR);
    const anchorStart = Math.floor(rand() * 2 * SR);
    const emitFrom = anchorStart + (rand() < 0.5 ? 0 : Math.round(0.6 * SR));
    const span = Math.round((0.5 + rand() * 18.0) * SR);
    const endAbs = emitFrom + span;

    const frames = [];
    for (let s = emitFrom; s + VAD_FRAME <= endAbs; s += VAD_FRAME) {
      frames.push({ start: s, end: s + VAD_FRAME, prob: rand(), rms: rand() * 0.2 });
    }

    const u = createUtteranceState({
      lineId: `u_${trial}`,
      anchorStart,
      emitFrom,
      maxUtteranceSamples: startMax,
      vadFrames: frames
    });
    const cfg = makeCfg({ effectiveMaxUtteranceSamples: nextMax });
    const chunks = planFinishChunks({
      u,
      endAbs,
      cfg,
      makeLineId: () => `c_${seq++}`
    });

    assert.ok(chunks.length >= 1);
    let prevEnd = emitFrom;
    for (const chunk of chunks) {
      const cap = chunk.u.maxUtteranceSamples;
      assert.ok(chunk.endAbs > prevEnd, `trial ${trial}: chunk did not advance (${chunk.endAbs} <= ${prevEnd})`);
      assert.ok(chunk.endAbs - chunk.u.anchorStart <= cap, `trial ${trial}: chunk exceeded cap`);
      prevEnd = chunk.endAbs;
    }
    assert.equal(prevEnd, endAbs, `trial ${trial}: tail audio dropped (${prevEnd} !== ${endAbs})`);
  }
});

test("property: planSplit never split-finishes on dips shorter than 192ms", () => {
  const cfg = makeCfg();
  const totalFrames = Math.ceil(cfg.splitTriggerSamples / VAD_FRAME) + 6;
  for (let dipFrames = 1; dipFrames <= 5; dipFrames += 1) {
    const speechEndFrame = totalFrames - dipFrames;
    const frames = [];
    for (let i = 0; i < speechEndFrame; i += 1) {
      frames.push({ start: i * VAD_FRAME, end: (i + 1) * VAD_FRAME, prob: 0.9, rms: 0.1 });
    }
    for (let i = speechEndFrame; i < totalFrames; i += 1) {
      frames.push({ start: i * VAD_FRAME, end: (i + 1) * VAD_FRAME, prob: 0.01, rms: 0.001 });
    }
    const seg = createSegmenter();
    seg.speechActive = true;
    seg.lastSpeechEnd = speechEndFrame * VAD_FRAME;
    seg.silenceSamples = dipFrames * VAD_FRAME;
    const u = createUtteranceState({
      lineId: "dip",
      anchorStart: 0,
      emitFrom: 0,
      maxUtteranceSamples: cfg.maxUtteranceSamples,
      vadFrames: frames
    });
    const decision = planSplit(u, seg, totalFrames * VAD_FRAME, cfg);
    assert.equal(decision.action, "split", `expected split for ${dipFrames}-frame dip`);
    assert.ok(decision.splitEnd > 0);
  }

  // At 6 frames (192ms) real pause with quiet valley at end, split-finish fires with tailCap = frameEnd.
  const speechEndFrame = totalFrames - 6;
  const frames = [];
  for (let i = 0; i < speechEndFrame; i += 1) {
    frames.push({ start: i * VAD_FRAME, end: (i + 1) * VAD_FRAME, prob: 0.9, rms: 0.1 });
  }
  for (let i = speechEndFrame; i < totalFrames; i += 1) {
    frames.push({ start: i * VAD_FRAME, end: (i + 1) * VAD_FRAME, prob: 0.01, rms: 0.001 });
  }
  const seg = createSegmenter();
  seg.speechActive = true;
  seg.lastSpeechEnd = speechEndFrame * VAD_FRAME;
  seg.silenceSamples = 6 * VAD_FRAME;
  const u = createUtteranceState({
    lineId: "pause",
    anchorStart: 0,
    emitFrom: 0,
    maxUtteranceSamples: cfg.maxUtteranceSamples,
    vadFrames: frames
  });
  const frameEnd = totalFrames * VAD_FRAME;
  const decision = planSplit(u, seg, frameEnd, cfg);
  assert.equal(decision.action, "finish");
  assert.equal(decision.tailCap, frameEnd);
});

test("planFinalWindow preserves LFR padLeft alignment, respects tailCap, and blocks hotword adoption", () => {
  const cfg = makeCfg();
  const u = createUtteranceState({
    lineId: "w1",
    anchorStart: 0,
    emitFrom: 0,
    maxUtteranceSamples: cfg.maxUtteranceSamples,
    vadFrames: []
  });
  // Short 0.5s audio at stream start needs LFR-aligned left padding.
  const shortPlan = planFinalWindow({
    u,
    endAbs: Math.round(0.5 * SR),
    isSplit: true,
    ringTotal: Math.round(0.5 * SR),
    ringSize: Math.round(0.5 * SR),
    lastFlushEnd: 0,
    hotwordTrie: null,
    sessionId: 1,
    cfg
  });
  assert.equal(shortPlan.empty, false);
  assert.equal(shortPlan.padLeft % LFR_FRAME, 0);
  assert.ok(shortPlan.padLeft > 0);

  // Hotword trie prevents adopting hotword-less interim.
  const end = Math.round(2.0 * SR);
  u.lastCleanInterim = {
    text: "plain",
    decodeStart: 0,
    decodedEnd: end,
    emitOffsetSamples: 0,
    hotwordTrie: null
  };
  const noHot = planFinalWindow({
    u, endAbs: end, isSplit: true, ringTotal: end + 16000, ringSize: end + 16000,
    lastFlushEnd: 0, hotwordTrie: null, sessionId: 1, cfg
  });
  assert.ok(noHot.adopted);
  const withHot = planFinalWindow({
    u, endAbs: end, isSplit: true, ringTotal: end + 16000, ringSize: end + 16000,
    lastFlushEnd: 0, hotwordTrie: { id: 1 }, sessionId: 1, cfg
  });
  assert.equal(withHot.adopted, null);

  // tailCap bounds right tail pad when ring contains extra buffered audio.
  const capped = planFinalWindow({
    u, endAbs: end, isSplit: false, tailCap: end + 1024,
    ringTotal: end + 16000, ringSize: end + 16000,
    lastFlushEnd: 0, hotwordTrie: null, sessionId: 1, cfg
  });
  assert.equal(capped.end, end + 1024);
});

test("stepSegmenter drives onset -> speculative -> cancel -> finish and splits on u.anchorStart", () => {
  const cfg = makeCfg({
    effectiveSplitTriggerSamples: Math.round(5.5 * SR),
    effectiveMaxUtteranceSamples: Math.round(6.0 * SR)
  });
  const seg = createSegmenter();
  let t = 0;
  let res;
  for (let i = 0; i < 3; i += 1) {
    res = stepSegmenter(seg, null, { probability: 0.8, rms: 0.1, frameStart: t, frameEnd: t + VAD_FRAME }, cfg);
    t += VAD_FRAME;
  }
  assert.equal(res.action, "onset");
  const u = createUtteranceState({
    lineId: "s1",
    anchorStart: Math.round(4.0 * SR), // simulate split utterance with 0.6s left context
    emitFrom: Math.round(4.6 * SR),
    maxUtteranceSamples: Math.round(6.0 * SR),
    vadFrames: []
  });
  seg.anchorStart = u.emitFrom;

  // 11 silent frames -> speculative
  for (let i = 0; i < 11; i += 1) {
    res = stepSegmenter(seg, u, { probability: 0.01, rms: 0.001, frameStart: t, frameEnd: t + VAD_FRAME }, cfg);
    t += VAD_FRAME;
  }
  assert.equal(res.action, "speculative");
  u.speculativeTask = Promise.resolve();

  // Resumed speech cancels speculative
  res = stepSegmenter(seg, u, { probability: 0.8, rms: 0.1, frameStart: t, frameEnd: t + VAD_FRAME }, cfg);
  assert.equal(res.cancelSpeculative, true);
  u.speculativeTask = null;

  // Split trigger uses u.anchorStart (4.0s + 5.5s = 9.5s), NOT seg.anchorStart (4.6s + 5.5s = 10.1s).
  const splitFrameStart = Math.round(9.5 * SR) - VAD_FRAME;
  res = stepSegmenter(seg, u, { probability: 0.8, rms: 0.1, frameStart: splitFrameStart, frameEnd: Math.round(9.5 * SR) }, cfg);
  assert.equal(res.action, "split");

  // 15 silent frames -> finish
  t = Math.round(9.5 * SR);
  for (let i = 0; i < 15; i += 1) {
    res = stepSegmenter(seg, u, { probability: 0.01, rms: 0.001, frameStart: t, frameEnd: t + VAD_FRAME }, cfg);
    t += VAD_FRAME;
  }
  assert.equal(res.action, "finish");
});
