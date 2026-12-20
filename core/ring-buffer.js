(function (global) {
  "use strict";

  function createRingBuffer(capacity) {
    return {
      data: new Int16Array(capacity),
      head: 0,
      size: 0,
      total: 0,
      append(chunk) {
        if (!chunk?.length) return;
        const cap = this.data.length;
        if (chunk.length >= cap) {
          this.data.set(chunk.subarray(chunk.length - cap));
          this.head = 0;
          this.size = cap;
          this.total += chunk.length;
          return;
        }
        const first = Math.min(chunk.length, cap - this.head);
        this.data.set(chunk.subarray(0, first), this.head);
        if (first < chunk.length) {
          this.data.set(chunk.subarray(first), 0);
        }
        this.head = (this.head + chunk.length) % cap;
        this.size = Math.min(cap, this.size + chunk.length);
        this.total += chunk.length;
      },
      read(startAbs, endAbs, outBuf) {
        const cap = this.data.length;
        const oldest = this.total - this.size;
        const start = Math.max(oldest, startAbs);
        const end = Math.min(this.total, endAbs);
        if (end <= start) return null;
        const len = end - start;
        const startOffset = (this.head - (this.total - start) + cap) % cap;
        if (outBuf) {
          const dst = outBuf.length >= len ? outBuf : new Int16Array(len);
          if (startOffset + len <= cap) {
            dst.set(this.data.subarray(startOffset, startOffset + len), 0);
          } else {
            const first = cap - startOffset;
            dst.set(this.data.subarray(startOffset), 0);
            dst.set(this.data.subarray(0, len - first), first);
          }
          return dst.subarray(0, len);
        }
        if (startOffset + len <= cap) {
          return this.data.slice(startOffset, startOffset + len);
        }
        const out = new Int16Array(len);
        const first = cap - startOffset;
        out.set(this.data.subarray(startOffset));
        out.set(this.data.subarray(0, len - first), first);
        return out;
      }
    };
  }

  const api = Object.freeze({ createRingBuffer });
  global.LIVE_CORE = Object.assign({}, global.LIVE_CORE, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
