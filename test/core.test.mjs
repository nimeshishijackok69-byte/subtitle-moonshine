import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "..");

const LIVE_SUBS = require(path.join(repoRoot, "constants.js"));
const { createRingBuffer } = require(path.join(repoRoot, "core/ring-buffer.js"));
const {
  clampSurrogateBoundary,
  getLongestCommonPrefix,
  normalizeTranscript,
  isUsableTranscript
} = require(path.join(repoRoot, "core/transcript-text.js"));
const {
  parseTokenTable,
  parseHotwordsInput,
  findDroppedHotwords,
  buildHotwordTrie,
  stepHotwordTrie,
  passesConfidenceGate,
  decodeSenseVoice
} = require(path.join(repoRoot, "core/ctc-decoder.js"));
const SenseVoiceFrontend = require(path.join(repoRoot, "sensevoice-frontend.js"));

test("constants exports frozen shared contracts", () => {
  assert.equal(Object.isFrozen(LIVE_SUBS), true);
  assert.equal(Object.isFrozen(LIVE_SUBS.MSG), true);
  assert.equal(Object.isFrozen(LIVE_SUBS.STORAGE_KEYS), true);
  assert.equal(LIVE_SUBS.DEFAULTS.chunkMs, 25);
  assert.equal(LIVE_SUBS.DEFAULTS.opacity, 0.60);
  assert.equal("OVERLAY_CSS" in LIVE_SUBS, false);
});

test("ring buffer handles wrap-around, large chunks, and reusable outBuf", () => {
  const rb = createRingBuffer(6);
  rb.append(Int16Array.from([1, 2, 3, 4]));
  assert.deepEqual(Array.from(rb.read(0, 4)), [1, 2, 3, 4]);

  rb.append(Int16Array.from([5, 6, 7, 8]));
  assert.equal(rb.total, 8);
  assert.equal(rb.size, 6);
  assert.deepEqual(Array.from(rb.read(0, 8)), [3, 4, 5, 6, 7, 8]);

  const scratch = new Int16Array(10);
  const view = rb.read(4, 7, scratch);
  assert.deepEqual(Array.from(view), [5, 6, 7]);
  assert.equal(view.buffer, scratch.buffer);

  rb.append(Int16Array.from([10, 11, 12, 13, 14, 15, 16, 17]));
  assert.deepEqual(Array.from(rb.read(0, rb.total)), [12, 13, 14, 15, 16, 17]);
  assert.equal(rb.read(0, 2), null);
});

test("transcript text preserves surrogate pairs and normalizes Japanese spacing", () => {
  const emoji = "あ😀い";
  assert.equal(clampSurrogateBoundary(emoji, 2), 1);
  assert.equal(getLongestCommonPrefix("あ😀い", "あ😀う"), 3);

  assert.equal(normalizeTranscript("  そう だ ね 。  "), "そうだね。");
  assert.equal(normalizeTranscript("コーヒー を 飲む"), "コーヒーを飲む");
  assert.equal(normalizeTranscript("ナルト ・ サスケ"), "ナルト・サスケ");
  assert.equal(normalizeTranscript("え？ What happened"), "え? What happened");
  assert.equal(normalizeTranscript("<|Speech|>はい 。"), "はい。");

  assert.equal(isUsableTranscript("はい。"), true);
  assert.equal(isUsableTranscript("。。。"), false);
  assert.equal(isUsableTranscript("ああああああああ"), false);
});

test("hotwords parser reports dropped 1-char items and trie boosts match", () => {
  assert.deepEqual(parseHotwordsInput("ルーディ, あ、ゼニス\nA"), ["ルーディ", "ゼニス"]);
  assert.deepEqual(findDroppedHotwords("ルーディ, あ、ゼニス\nA"), ["あ", "A"]);

  const table = parseTokenTable([
    "<blank> 0",
    "<unk> 1",
    "<s> 2",
    "▁ 3",
    "▁ル 4",
    "ー 5",
    "ディ 6",
    "<|Speech|> 7",
    "<|Applause|> 8",
    "<|nospeech|> 9"
  ].join("\n"));

  const trie = buildHotwordTrie("ルーディ", table.reverse, table.spaceId);
  assert.ok(trie);
  const s1 = stepHotwordTrie(trie, trie, 4, 2.5);
  const s2 = stepHotwordTrie(trie, s1.nt, 5, 2.5);
  const s3 = stepHotwordTrie(trie, s2.nt, 6, 2.5);
  assert.ok(s1.delta + s2.delta + s3.delta > 2.4);
});

test("confidence gate hard-vetoes nospeech and elevates applause/laughter bars", () => {
  // Normal speech passes above 0.60 for short tokens
  assert.equal(passesConfidenceGate(4, 4 * 0.62, "<|Speech|>"), true);
  // Applause requires >= 0.72 for <= 8 tokens
  assert.equal(passesConfidenceGate(4, 4 * 0.65, "<|Applause|>"), false);
  assert.equal(passesConfidenceGate(4, 4 * 0.75, "<|Applause|>"), true);
  assert.equal(passesConfidenceGate(4, 4 * 0.65, "<|Laughter|>"), false);
  // BGM uses 0.65 bar for <= 8 tokens
  assert.equal(passesConfidenceGate(4, 4 * 0.62, "<|BGM|>"), false);
  assert.equal(passesConfidenceGate(4, 4 * 0.68, "<|BGM|>"), true);
  // nospeech hard-vetoes <= 12 tokens even at 0.99 confidence, and < 0.85 even when long
  assert.equal(passesConfidenceGate(6, 6 * 0.99, "<|nospeech|>"), false);
  assert.equal(passesConfidenceGate(20, 20 * 0.70, "<|nospeech|>"), false);
  assert.equal(passesConfidenceGate(20, 20 * 0.90, "<|nospeech|>"), true);
});

test("decodeSenseVoice returns gated metadata and suppresses duplicate across skipFrames", () => {
  const table = parseTokenTable([
    "<blank> 0",
    "あ 1",
    "い 2",
    "<|Speech|> 3",
    "<|Applause|> 4"
  ].join("\n"));

  // 4 prefix frames + 3 audio frames, vocab 5
  const V = 5;
  const T = 7;
  const data = new Float32Array(T * V).fill(-10);
  // Frame 2 = event tag <|Speech|>
  data[2 * V + 3] = 10;
  // Audio frames: [あ, あ, い]
  data[4 * V + 1] = 10;
  data[5 * V + 1] = 10;
  data[6 * V + 2] = 10;

  const full = decodeSenseVoice({ dims: [1, T, V], data }, table, { prefixFrames: 4, withMeta: true });
  assert.equal(full.text, "あい");
  assert.equal(full.gated, false);
  assert.equal(full.eventTag, "<|Speech|>");

  // Skipping 1 frame seeds previous=あ, so second あ is suppressed leaving い
  const skipped = decodeSenseVoice({ dims: [1, T, V], data }, table, { prefixFrames: 4, skipFrames: 1, withMeta: true });
  assert.equal(skipped.text, "い");

  // Low-confidence applause is flagged gated=true
  const data2 = new Float32Array(T * V).fill(0);
  data2[2 * V + 4] = 10; // <|Applause|>
  data2[4 * V + 1] = 1.5; // weak prob (< 0.72)
  const gated = decodeSenseVoice({ dims: [1, T, V], data: data2 }, table, { prefixFrames: 4, withMeta: true });
  assert.equal(gated.text, "");
  assert.equal(gated.gated, true);
  assert.equal(gated.eventTag, "<|Applause|>");
});

test("SenseVoiceFrontend incremental cache matches full compute", () => {
  const cfg = JSON.parse(readFileSync(path.join(repoRoot, "models/sensevoice/frontend.json"), "utf8"));
  const pcm = new Int16Array(32000);
  for (let i = 0; i < pcm.length; i += 1) {
    pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / 16000));
  }

  const feFull = new SenseVoiceFrontend(cfg);
  const full = feFull.computeFeatures(pcm);
  const fullCopy = Float32Array.from(full.data);

  const feInc = new SenseVoiceFrontend(cfg);
  feInc.computeFeatures(pcm.subarray(0, 16000), "utt-1");
  const inc = feInc.computeFeatures(pcm, "utt-1");

  assert.equal(inc.frames, full.frames);
  assert.equal(inc.dim, full.dim);
  for (let i = 0; i < fullCopy.length; i += 1) {
    assert.ok(Math.abs(inc.data[i] - fullCopy[i]) < 1e-5, `mismatch at ${i}`);
  }
});

test("hotword trie refunds incomplete prefix potential, blocks space bypass, and keeps max suffix hitBank", () => {
  const { hotwordBeamIds } = require(path.join(repoRoot, "core/ctc-decoder.js"));
  const table = parseTokenTable([
    "<blank> 0",
    "<unk> 1",
    "<s> 2",
    "▁ 3",
    "東 4",
    "京 5",
    "都 6",
    "別 7",
    "<|Speech|> 8"
  ].join("\n"));

  // Space token between 東 and 京 must NOT earn 東京 boost.
  const trieSpace = buildHotwordTrie("東京", table.reverse, table.spaceId);
  const p1 = stepHotwordTrie(trieSpace, trieSpace, 4, 2.5);
  const p2 = stepHotwordTrie(trieSpace, p1.nt, 3, 2.5);
  const p3 = stepHotwordTrie(trieSpace, p2.nt, 5, 2.5);
  assert.ok(Math.abs(p1.delta + p2.delta + p3.delta) < 1e-6);

  // Nested 東京,東京都 + suffix 京都: 都 must keep at least 1.0 hitBank (from 京都), not just 1/3.
  const trieNested = buildHotwordTrie("東京,東京都,京都", table.reverse, table.spaceId);
  const n1 = stepHotwordTrie(trieNested, trieNested, 4, 2.5);
  const n2 = stepHotwordTrie(trieNested, n1.nt, 5, 2.5);
  const n3 = stepHotwordTrie(trieNested, n2.nt, 6, 2.5);
  assert.ok(n3.delta >= 2.5 - 1e-6, `expected >= 2.5 at 都, got ${n3.delta}`);

  // Incomplete prefix [東, 京] for hotword 東京都 must NOT beat slightly stronger organic [東, 別] once potential is refunded.
  const trieInc = buildHotwordTrie("東京都", table.reverse, table.spaceId);
  const V = 9;
  const T = 2;
  const logits = new Float32Array(T * V).fill(-10);
  logits[0 * V + 4] = 0; // 東
  logits[1 * V + 5] = 0; // 京 (incomplete hotword prefix)
  logits[1 * V + 7] = 0.5; // 別 (higher acoustic score)
  const ids = hotwordBeamIds(logits, 0, T, V, trieInc, 8, 8, 2.5);
  assert.deepEqual(ids.map((x) => x.id), [4, 7]);
});
