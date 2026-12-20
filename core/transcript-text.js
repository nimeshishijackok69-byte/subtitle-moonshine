(function (global) {
  "use strict";

  function clampSurrogateBoundary(str, idx) {
    if (idx <= 0 || idx >= str.length) return idx;
    const code = str.charCodeAt(idx);
    const prev = str.charCodeAt(idx - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      return idx - 1;
    }
    return idx;
  }

  function getLongestCommonPrefix(a, b) {
    if (!a || !b) return 0;
    const maxLen = Math.min(a.length, b.length);
    let i = 0;
    while (i < maxLen && a[i] === b[i]) i++;
    return clampSurrogateBoundary(a, i);
  }

  // Zero-width lookbehind keeps every gap in runs like `そう だ ね` independently
  // matchable. U+30FC (ー), U+30FB (・), U+301C/FF5E (〜/～) are Script=Common.
  const JP_CHAR = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30FC\\u30FB\\u301C\\uFF5E]";
  const JP_SPACE_RE = new RegExp(`(?<=${JP_CHAR})\\s+(?=${JP_CHAR})`, "gu");
  const JP_AFTER_PUNCT_RE = new RegExp(`([、。！？!?])\\s+(?=${JP_CHAR})`, "gu");

  function normalizeTranscript(text) {
    let value = String(text || "").normalize("NFKC").trim();
    value = value.replace(/<\|[^|]*\|>/g, "");
    value = value.replace(/\s+/g, " ");
    value = value.replace(JP_SPACE_RE, "");
    value = value.replace(/\s+([、。！？!?])/g, "$1");
    value = value.replace(JP_AFTER_PUNCT_RE, "$1");
    return value.trim();
  }

  function isUsableTranscript(text) {
    if (!text) return false;
    if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}0-9A-Za-z]/u.test(text)) return false;
    if (/(.)\1{6,}/u.test(text)) return false;
    return true;
  }

  const api = Object.freeze({
    clampSurrogateBoundary,
    getLongestCommonPrefix,
    normalizeTranscript,
    isUsableTranscript
  });
  global.LIVE_CORE = Object.assign({}, global.LIVE_CORE, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
