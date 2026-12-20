(function (global) {
  "use strict";

  const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

  const NON_SPEECH_HARD_TAGS = new Set([
    "<|nospeech|>"
  ]);

  const NON_SPEECH_ELEVATED_TAGS = new Set([
    "<|Applause|>",
    "<|Laughter|>",
    "<|Sing|>",
    "<|Cough|>",
    "<|Sneeze|>",
    "<|Cry|>",
    "<|Breath|>",
    "<|Event_UNK|>",
    "<|GBG|>"
  ]);

  const NON_SPEECH_MEDIUM_TAGS = new Set([
    "<|BGM|>",
    "<|Speech_Noise|>"
  ]);

  function parseTokenTable(text) {
    const map = new Map();
    const reverse = new Map();
    let maxId = 0;
    for (const line of text.split(/\r?\n/)) {
      const idx = line.lastIndexOf(" ");
      if (idx !== -1) {
        const token = line.slice(0, idx);
        const id = Number(line.slice(idx + 1));
        if (!Number.isNaN(id)) {
          map.set(id, token);
          if (id > maxId) maxId = id;
          if (id > 2 && token && !token.startsWith("<|") && !reverse.has(token)) {
            reverse.set(token, id);
          }
        }
      }
    }
    const wordMask = new Uint8Array(maxId + 1);
    for (const [id, token] of map) {
      if (id > 0 && token && !token.startsWith("<|") && WORD_CHAR_RE.test(token)) {
        wordMask[id] = 1;
      }
    }
    return { map, reverse, wordMask, spaceId: reverse.get("▁") ?? -1 };
  }

  function parseHotwordsInput(raw) {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : String(raw).split(/[\r\n,、]+/);
    return items.map((s) => String(s || "").trim().normalize("NFKC")).filter((s) => s.length >= 2);
  }

  function findDroppedHotwords(raw) {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : String(raw).split(/[\r\n,、]+/);
    return items.map((s) => String(s || "").trim().normalize("NFKC")).filter((s) => s.length === 1);
  }

  function tokenizeHotwordVariant(chars, initialWordStart, textToId) {
    if (!textToId) return null;
    const ids = [];
    let i = 0;
    let wordStart = initialWordStart;
    while (i < chars.length) {
      if (/\s/.test(chars[i])) {
        wordStart = true;
        i += 1;
        continue;
      }
      let matched = false;
      for (let len = Math.min(8, chars.length - i); len >= 1; len -= 1) {
        const sub = chars.slice(i, i + len).join("");
        const id = (wordStart ? textToId.get("▁" + sub) : undefined) ?? textToId.get(sub);
        if (id !== undefined) {
          ids.push(id);
          i += len;
          wordStart = false;
          matched = true;
          break;
        }
      }
      if (!matched) return null;
    }
    return ids.length ? ids : null;
  }

  function buildHotwordTrie(rawHotwords, textToId, spaceId = -1) {
    const list = parseHotwordsInput(rawHotwords);
    if (!list.length || !textToId) return null;
    let nextNodeId = 1;
    const makeNode = (depth) => ({
      id: depth === 0 ? 0 : nextNodeId++,
      depth,
      children: new Map(),
      fail: null,
      isEnd: false,
      bank: 0,
      hitBank: 0,
      pot: 0,
      minToEnd: Infinity
    });
    const root = makeNode(0);
    root.spaceId = spaceId;
    let count = 0;

    const insertSeq = (seq) => {
      let node = root;
      for (let d = 0; d < seq.length; d += 1) {
        const id = seq[d];
        let child = node.children.get(id);
        if (!child) {
          child = makeNode(d + 1);
          node.children.set(id, child);
        }
        node = child;
      }
      node.isEnd = true;
    };

    for (const word of list) {
      const chars = Array.from(word);
      const seqSpaced = tokenizeHotwordVariant(chars, true, textToId);
      const seqRaw = tokenizeHotwordVariant(chars, false, textToId);
      if (!seqSpaced && !seqRaw) continue;
      if (seqSpaced) insertSeq(seqSpaced);
      if (seqRaw && (!seqSpaced || seqRaw.length !== seqSpaced.length || seqRaw.some((v, i) => v !== seqSpaced[i]))) {
        insertSeq(seqRaw);
      }
      count += 1;
    }
    if (count === 0) return null;

    const computeMinToEnd = (node) => {
      let best = node.isEnd ? 0 : Infinity;
      for (const child of node.children.values()) {
        const childDist = 1 + computeMinToEnd(child);
        if (childDist < best) best = childDist;
      }
      node.minToEnd = best;
      return best;
    };
    computeMinToEnd(root);

    const assignPotentials = (node, depthSinceAnchor, hasAncestorEnd) => {
      for (const child of node.children.values()) {
        const nextSince = depthSinceAnchor + 1;
        if (child.isEnd) {
          child.bank = hasAncestorEnd ? Math.min(1.0, nextSince / child.depth) : 1.0;
          child.pot = 0;
          assignPotentials(child, 0, true);
        } else {
          const denom = nextSince + child.minToEnd;
          child.bank = 0;
          child.pot = Number.isFinite(denom) && denom > 0 ? nextSince / denom : 0;
          assignPotentials(child, nextSince, hasAncestorEnd);
        }
      }
    };
    assignPotentials(root, 0, false);

    root.fail = root;
    const queue = [];
    for (const child of root.children.values()) {
      child.fail = root;
      child.hitBank = child.isEnd ? child.bank : 0;
      queue.push(child);
    }
    for (let head = 0; head < queue.length; head += 1) {
      const u = queue[head];
      for (const [tokId, v] of u.children) {
        let f = u.fail;
        while (f !== root && !f.children.has(tokId)) {
          f = f.fail;
        }
        v.fail = f.children.get(tokId) || root;
        // Preserve the stronger hitBank when a nested extension terminates at the same token as a suffix hotword.
        v.hitBank = v.isEnd ? Math.max(v.bank, v.fail.hitBank || 0) : (v.fail.hitBank || 0);
        queue.push(v);
      }
    }

    return root;
  }

  function stepHotwordTrie(root, node, c, hwScale) {
    let cur = node;
    while (cur !== root && !cur.children.has(c)) {
      cur = cur.fail;
    }
    const nt = cur.children.get(c) || root;
    const delta = (nt.hitBank + nt.pot - node.pot) * hwScale;
    return { nt, delta };
  }

  function passesConfidenceGate(tokenCount, probSum, eventTag) {
    if (tokenCount === 0) return false;
    const meanP = probSum / tokenCount;
    if (meanP < 0.50) return false;
    if (tokenCount <= 6 && meanP < 0.60) return false;
    if (NON_SPEECH_HARD_TAGS.has(eventTag)) {
      if (tokenCount <= 12 || meanP < 0.85) return false;
    } else if (NON_SPEECH_ELEVATED_TAGS.has(eventTag)) {
      if (tokenCount <= 8 && meanP < 0.72) return false;
    } else if (NON_SPEECH_MEDIUM_TAGS.has(eventTag)) {
      if (tokenCount <= 8 && meanP < 0.65) return false;
    }
    return true;
  }

  function frameTokenProb(data, base, vocab, bestScore) {
    if (!Number.isFinite(bestScore)) return 0;
    let sum = 0;
    const cutoff = bestScore - 15;
    for (let id = 0; id < vocab; id += 1) {
      const s = data[base + id];
      if (s > cutoff) sum += Math.exp(s - bestScore);
    }
    return sum > 0 ? 1 / sum : 0;
  }

  function hotwordBeamIds(data, startFrame, frames, vocab, trieRoot, beamWidth = 8, topK = 8, hwScale = 2.5) {
    const NEG_INF = -1e30;
    const VOCAB_STRIDE = Math.max(65536, vocab + 1);
    const logAdd = (a, b) => (a <= NEG_INF ? b : b <= NEG_INF ? a : (a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b))));
    const topIdx = new Int32Array(topK);
    const topRaw = new Float32Array(topK);
    const topVal = new Float32Array(topK);
    const edgeCache = new Map();
    let nextPrefixId = 1;
    const getPrefixId = (parentPrefixId, c) => {
      const k = parentPrefixId * VOCAB_STRIDE + c;
      let pid = edgeCache.get(k);
      if (pid === undefined) {
        pid = nextPrefixId++;
        edgeCache.set(k, pid);
      }
      return pid;
    };

    let beams = [{
      prefixId: 0, parent: null, token: -1,
      pb: 0, pnb: NEG_INF, total: 0,
      trie: trieRoot, lp: 0, bestExt: 0
    }];

    for (let t = startFrame; t < frames; t += 1) {
      const base = t * vocab;
      let maxL = -Infinity;
      for (let v = 0; v < vocab; v += 1) {
        const s = data[base + v];
        if (s > maxL) maxL = s;
      }
      if (!Number.isFinite(maxL)) continue;

      const cut = maxL - 15;
      const rawBlank = data[base];
      let sumExp = rawBlank > cut ? Math.exp(rawBlank - maxL) : 0;
      topIdx.fill(-1);
      topRaw.fill(-Infinity);
      for (let v = 1; v < vocab; v += 1) {
        const s = data[base + v];
        if (s > cut) sumExp += Math.exp(s - maxL);
        if (!Number.isFinite(s) || s <= topRaw[topK - 1]) continue;
        let pos = topK - 1;
        while (pos > 0 && topRaw[pos - 1] < s) {
          topRaw[pos] = topRaw[pos - 1];
          topIdx[pos] = topIdx[pos - 1];
          pos -= 1;
        }
        topRaw[pos] = s;
        topIdx[pos] = v;
      }
      if (!(sumExp > 0) || !Number.isFinite(sumExp)) continue;
      const lse = maxL + Math.log(sumExp);
      const blankLp = Number.isFinite(rawBlank) ? rawBlank - lse : NEG_INF;
      for (let i = 0; i < topK; i += 1) {
        topVal[i] = topIdx[i] >= 0 ? topRaw[i] - lse : -Infinity;
      }

      const next = new Map();
      const ensure = (prefixId, parent, token, trie, lp, extScore) => {
        let b = next.get(prefixId);
        if (!b) {
          b = { prefixId, parent, token, pb: NEG_INF, pnb: NEG_INF, total: NEG_INF, trie, lp, bestExt: extScore };
          next.set(prefixId, b);
        } else if (extScore > b.bestExt) {
          b.bestExt = extScore;
          b.parent = parent;
          b.trie = trie;
          b.lp = lp;
        }
        return b;
      };

      for (let bi = 0; bi < beams.length; bi += 1) {
        const beam = beams[bi];
        const same = ensure(beam.prefixId, beam.parent, beam.token, beam.trie, beam.lp, beam.total);
        same.pb = logAdd(same.pb, beam.total + blankLp);

        for (let i = 0; i < topK; i += 1) {
          const c = topIdx[i];
          if (c < 0) continue;
          if (c === beam.token) {
            same.pnb = logAdd(same.pnb, beam.pnb + topVal[i]);
            if (beam.pnb > NEG_INF && topVal[i] > same.lp) {
              same.lp = topVal[i];
            }
            if (beam.pb > NEG_INF) {
              const { nt, delta } = stepHotwordTrie(trieRoot, beam.trie, c, hwScale);
              const npid = getPrefixId(beam.prefixId, c);
              const score = beam.pb + topVal[i] + delta;
              const nb = ensure(npid, beam, c, nt, topVal[i], score);
              nb.pnb = logAdd(nb.pnb, score);
            }
          } else {
            const { nt, delta } = stepHotwordTrie(trieRoot, beam.trie, c, hwScale);
            const npid = getPrefixId(beam.prefixId, c);
            const score = beam.total + topVal[i] + delta;
            const nb = ensure(npid, beam, c, nt, topVal[i], score);
            nb.pnb = logAdd(nb.pnb, score);
          }
        }
      }

      const candidates = [];
      for (const b of next.values()) {
        b.total = logAdd(b.pb, b.pnb);
        candidates.push(b);
      }
      candidates.sort((a, b) => b.total - a.total);
      if (candidates.length > beamWidth) candidates.length = beamWidth;
      beams = candidates;
    }

    // Refund any unbanked partial-match potential at window end so incomplete
    // prefixes never retain free score over ordinary words.
    let best = beams[0];
    let bestFinal = best ? best.total - (best.trie?.pot || 0) * hwScale : NEG_INF;
    for (let i = 1; i < beams.length; i += 1) {
      const b = beams[i];
      const finalScore = b.total - (b.trie?.pot || 0) * hwScale;
      if (finalScore > bestFinal) {
        bestFinal = finalScore;
        best = b;
      }
    }
    const out = [];
    for (let cur = best; cur && cur.token !== -1; cur = cur.parent) {
      out.push({ id: cur.token, p: Math.exp(cur.lp) });
    }
    return out.reverse();
  }

  function decodeSenseVoice(logits, tokenTable, options = {}) {
    const tokens = tokenTable?.map || tokenTable;
    const wordMask = tokenTable?.wordMask || null;
    const withMeta = Boolean(options.withMeta);
    const empty = (gated = false, eventTag = "") => (withMeta ? { text: "", gated, eventTag, tokenCount: 0, meanProb: 0 } : "");
    if (!logits || !tokens) return empty();

    const dims = logits.dims;
    const frames = dims[dims.length - 2];
    const vocab = dims[dims.length - 1];
    const data = logits.data;
    const prefixFrames = Math.max(0, options.prefixFrames || 0);
    const skipFrames = Math.max(0, options.skipFrames || 0);
    const startFrame = prefixFrames + skipFrames;

    let eventTag = "";
    if (frames > 2) {
      const base2 = 2 * vocab;
      let best2 = 0;
      let bestS2 = -Infinity;
      for (let id = 0; id < vocab; id += 1) {
        const s = data[base2 + id];
        if (s > bestS2) { bestS2 = s; best2 = id; }
      }
      eventTag = tokens.get(best2) || "";
    }

    let text = "";
    let tokenCount = 0;
    let probSum = 0;

    const countsForGate = (id, tok) => (
      wordMask && id < wordMask.length
        ? wordMask[id] === 1
        : (!tok.startsWith("<|") && WORD_CHAR_RE.test(tok))
    );

    if (options.hotwordTrie) {
      const items = hotwordBeamIds(data, startFrame, frames, vocab, options.hotwordTrie, options.beamWidth, options.topK, options.hwScale);
      for (const item of items) {
        const tok = tokens.get(item.id) || "";
        if (tok.startsWith("<|")) continue;
        text += tok;
        if (countsForGate(item.id, tok)) {
          probSum += item.p;
          tokenCount += 1;
        }
      }
    } else {
      let previous = -1;
      if (startFrame > prefixFrames && startFrame <= frames) {
        const prevBase = (startFrame - 1) * vocab;
        let prevBest = 0;
        let prevBestScore = -Infinity;
        for (let id = 0; id < vocab; id += 1) {
          const score = data[prevBase + id];
          if (score > prevBestScore) { prevBestScore = score; prevBest = id; }
        }
        previous = prevBest;
      }

      for (let frame = startFrame; frame < frames; frame += 1) {
        const base = frame * vocab;
        let best = 0;
        let bestScore = -Infinity;
        for (let id = 0; id < vocab; id += 1) {
          const score = data[base + id];
          if (score > bestScore) { bestScore = score; best = id; }
        }
        if (best !== 0 && best !== previous) {
          const tok = tokens.get(best) || "";
          if (!tok.startsWith("<|")) {
            if (countsForGate(best, tok)) {
              probSum += frameTokenProb(data, base, vocab, bestScore);
              tokenCount += 1;
            }
            text += tok;
          }
        }
        previous = best;
      }
    }

    const cleaned = text.replace(/▁/g, " ").replace(/<\|[^|]*\|>/g, "").trim();
    if (!cleaned) return empty(false, eventTag);
    const meanProb = tokenCount ? probSum / tokenCount : 0;
    if (!passesConfidenceGate(tokenCount, probSum, eventTag)) {
      return empty(true, eventTag);
    }
    return withMeta
      ? { text: cleaned, gated: false, eventTag, tokenCount, meanProb }
      : cleaned;
  }

  const api = Object.freeze({
    NON_SPEECH_HARD_TAGS,
    NON_SPEECH_ELEVATED_TAGS,
    NON_SPEECH_MEDIUM_TAGS,
    parseTokenTable,
    parseHotwordsInput,
    findDroppedHotwords,
    tokenizeHotwordVariant,
    buildHotwordTrie,
    stepHotwordTrie,
    passesConfidenceGate,
    frameTokenProb,
    hotwordBeamIds,
    decodeSenseVoice
  });
  global.LIVE_CORE = Object.assign({}, global.LIVE_CORE, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
