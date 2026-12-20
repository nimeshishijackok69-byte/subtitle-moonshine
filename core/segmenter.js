(function (global) {
  "use strict";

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

  function createUtteranceState({ lineId, anchorStart, emitFrom, maxUtteranceSamples, vadFrames }) {
    return {
      lineId,
      anchorStart,
      emitFrom,
      maxUtteranceSamples,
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
      vadFrames
    };
  }

  function planSplit(u, segmenter, frameEnd, cfg) {
    const maxWin = u.maxUtteranceSamples || cfg.effectiveMaxUtteranceSamples || cfg.maxUtteranceSamples;
    const minSearch = u.emitFrom + cfg.splitSearchMinSamples;
    const maxSearch = Math.min(frameEnd - 2 * cfg.vadFrameSamples, u.anchorStart + maxWin);
    const valley = findBestSplitFrame(u.vadFrames, minSearch, maxSearch);
    const splitEnd = valley
      ? valley.end
      : Math.min(frameEnd, u.anchorStart + maxWin);

    if (segmenter.silenceSamples >= cfg.splitFinishMinSilenceSamples && splitEnd >= segmenter.lastSpeechEnd) {
      return {
        action: "finish",
        endAbs: segmenter.lastSpeechEnd,
        tailCap: frameEnd
      };
    }

    const remainingFrames = u.vadFrames.filter((f) => f.start >= splitEnd);
    const nextDecodeStart = Math.max(0, splitEnd - cfg.splitLeftContextSamples);
    return {
      action: "split",
      splitEnd,
      nextDecodeStart,
      nextAnchorStart: splitEnd,
      remainingFrames
    };
  }

  function planFinishChunks({ u, endAbs, tailCap = Infinity, cfg, makeLineId }) {
    const chunks = [];
    let cur = u;
    while (cur) {
      const maxWin = cur.maxUtteranceSamples || cfg.effectiveMaxUtteranceSamples || cfg.maxUtteranceSamples;
      if (endAbs <= cur.anchorStart + maxWin) {
        chunks.push({ u: cur, endAbs, isSplit: false, tailCap });
        break;
      }
      const minSearch = cur.emitFrom + cfg.splitSearchMinSamples;
      const maxSearch = Math.min(endAbs - 2 * cfg.vadFrameSamples, cur.anchorStart + maxWin);
      const valley = findBestSplitFrame(cur.vadFrames, minSearch, maxSearch);
      let splitEnd = valley
        ? valley.end
        : Math.min(endAbs - cfg.vadFrameSamples, cur.anchorStart + maxWin);
      if (splitEnd <= cur.emitFrom) {
        splitEnd = Math.min(endAbs, cur.anchorStart + maxWin);
      }
      if (splitEnd >= endAbs || splitEnd <= cur.emitFrom) {
        chunks.push({ u: cur, endAbs: Math.min(endAbs, cur.anchorStart + maxWin), isSplit: false, tailCap });
        break;
      }
      const remainingFrames = cur.vadFrames.filter((f) => f.start >= splitEnd);
      chunks.push({ u: cur, endAbs: splitEnd, isSplit: true, tailCap: Infinity });
      const nextDecodeStart = Math.max(0, splitEnd - cfg.splitLeftContextSamples);
      cur = createUtteranceState({
        lineId: makeLineId(),
        anchorStart: nextDecodeStart,
        emitFrom: splitEnd,
        maxUtteranceSamples: cfg.effectiveMaxUtteranceSamples || cfg.maxUtteranceSamples,
        vadFrames: remainingFrames
      });
    }
    return chunks;
  }

  function planFinalWindow({ u, endAbs, isSplit, tailCap = Infinity, ringTotal, ringSize, lastFlushEnd, hotwordTrie, sessionId, cfg }) {
    const maxWin = u.maxUtteranceSamples || cfg.effectiveMaxUtteranceSamples || cfg.maxUtteranceSamples;
    const end = isSplit
      ? Math.min(endAbs, u.anchorStart + maxWin, ringTotal)
      : Math.min(endAbs + cfg.tailPadSamples, u.anchorStart + maxWin, tailCap, ringTotal);
    const telemetryEnd = isSplit ? end : Math.min(endAbs, end);
    const emitFrom = Math.max(u.emitFrom ?? u.anchorStart, lastFlushEnd || 0);
    if (end <= emitFrom) {
      return { empty: true, end, telemetryEnd };
    }

    let decodeStart = u.anchorStart;
    if (end - decodeStart < cfg.minUtteranceSamples) {
      const targetDecodeStart = Math.max(0, end - cfg.minUtteranceSamples);
      if (emitFrom > targetDecodeStart && emitFrom <= end) {
        const backFrames = Math.ceil((emitFrom - targetDecodeStart) / cfg.lfrFrameSamples);
        decodeStart = Math.max(0, emitFrom - backFrames * cfg.lfrFrameSamples);
      } else {
        decodeStart = targetDecodeStart;
      }
    }

    const oldest = ringTotal - ringSize;
    const readStart = Math.max(oldest, decodeStart);
    const availLen = Math.max(0, end - readStart);
    if (availLen === 0) {
      return { empty: true, end, telemetryEnd };
    }
    const rawPadLeft = availLen < cfg.minUtteranceSamples ? cfg.minUtteranceSamples - availLen : 0;
    const padLeft = rawPadLeft > 0
      ? Math.ceil(rawPadLeft / cfg.lfrFrameSamples) * cfg.lfrFrameSamples
      : 0;
    const actualStart = readStart;
    const emitOffsetSamples = padLeft + Math.max(0, emitFrom - actualStart);

    const adopted = (!hotwordTrie &&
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
      cacheKey: `${sessionId}:${actualStart}:${padLeft}`
    };
  }

  function stepSegmenter(segmenter, u, frame, cfg) {
    const { probability, rms, frameStart, frameEnd } = frame;

    if (!segmenter.speechActive) {
      if (probability >= cfg.speechThreshold) {
        if (segmenter.speechRun === 0) segmenter.candidateStart = frameStart;
        segmenter.speechRun += 1;
        if (segmenter.speechRun >= cfg.speechOnsetFrames) {
          segmenter.speechActive = true;
          segmenter.speechStart = segmenter.candidateStart;
          const rawAnchor = Math.max(0, segmenter.candidateStart - cfg.anchorPrerollSamples);
          const emitFrom = Math.max(rawAnchor, cfg.lastFlushEnd || 0);
          segmenter.anchorStart = emitFrom;
          segmenter.lastSpeechEnd = frameEnd;
          segmenter.silenceSamples = 0;
          return {
            action: "onset",
            anchorStart: emitFrom,
            emitFrom,
            initialFrame: { start: frameStart, end: frameEnd, prob: probability, rms }
          };
        }
      } else {
        segmenter.speechRun = 0;
        segmenter.candidateStart = -1;
      }
      return { action: "none" };
    }

    if (u) {
      u.vadFrames.push({ start: frameStart, end: frameEnd, prob: probability, rms });
    }

    let cancelSpeculative = false;
    if (probability >= cfg.continueThreshold) {
      segmenter.lastSpeechEnd = frameEnd;
      segmenter.silenceSamples = 0;
      if (u?.speculativeTask) {
        cancelSpeculative = true;
      }
    } else {
      segmenter.silenceSamples += cfg.vadFrameSamples;
    }

    if (segmenter.silenceSamples >= cfg.endSilenceSamples) {
      return {
        action: "finish",
        endAbs: segmenter.lastSpeechEnd,
        tailCap: Infinity,
        cancelSpeculative
      };
    }

    const splitTrigger = cfg.effectiveSplitTriggerSamples || cfg.splitTriggerSamples;
    const windowAnchor = u ? u.anchorStart : segmenter.anchorStart;
    if (frameEnd - windowAnchor >= splitTrigger) {
      return {
        action: "split",
        frameEnd,
        cancelSpeculative
      };
    }

    if (u && !u.speculativeTask && !cancelSpeculative && segmenter.silenceSamples >= cfg.speculativeSilenceSamples) {
      return {
        action: "speculative",
        endAbs: segmenter.lastSpeechEnd,
        cancelSpeculative: false
      };
    }

    return { action: "none", cancelSpeculative };
  }

  const api = Object.freeze({
    createSegmenter,
    findBestSplitFrame,
    createUtteranceState,
    planSplit,
    planFinishChunks,
    planFinalWindow,
    stepSegmenter
  });
  global.LIVE_CORE = Object.assign({}, global.LIVE_CORE, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
