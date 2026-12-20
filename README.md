# Live Japanese Subtitles — On-Device AI

A Chrome/Edge MV3 extension that captures audio from a tab, transcribes Japanese speech locally, and draws selectable subtitles over the page.

No API key, no server, no cloud speech service. Recognition runs on a bundled SenseVoice int8 ONNX model with Silero VAD, through ONNX Runtime Web (WASM).

## Requirements

- Chrome or Edge 116+
- [Git LFS](https://git-lfs.com) — the model and WASM binaries are stored with LFS

## Install

```powershell
git lfs install
git clone https://github.com/nimeshishijackok69-byte/subtitle-moonshine.git
cd subtitle-moonshine
git lfs pull
```

Then load it:

1. Open `chrome://extensions` and enable **Developer mode**.
2. **Load unpacked** → select this folder.
3. Open the popup, set the overlay options, click **Start**.
4. In the share picker, choose the tab playing Japanese audio and turn on **Share audio**.

There is no key field; nothing to configure.

## Usage

Option | Range
--- | ---
Lines | 1–5
Font size | 20–48 px
Background opacity | 15–75% (default 60%)
Interim line | on/off
Hotwords | optional comma-separated terms (2+ chars), boosted on final lines

Hover the overlay to get the drag handle and close button. Subtitles are ordinary DOM text, so Yomitan and similar tools can read them. Closing the overlay is sticky until the next session starts.

## How it works

```
popup → service worker → offscreen document → AudioWorklet → 16 kHz PCM
                                                             ↓
                                        Silero VAD → SenseVoice → overlay
```

- **Offscreen document** owns `getDisplayMedia` and the Web Audio graph, which an MV3 service worker can't hold.
- **AudioWorklet** averages channels to mono, applies a 4th-order Butterworth low-pass at 7.5 kHz (skipped when the source is already ≤16 kHz), resamples by streaming linear interpolation, and posts 25 ms Int16 chunks as transferables.
- **Silero VAD** runs on 512-sample frames fed with the preceding 64 samples of context (the v5 wrapper relies on it). Onset needs 3 frames above `0.25`; an utterance closes after 15 silence frames (480 ms) below `0.20`. Windows are anchored at 400 ms pre-roll, padded 350 ms, floored at 1.0 s and capped at 8 s (shrinking to 6.0 s under high RTF).
- **SenseVoice** runs a JS fbank frontend (80 bins, LFR 7/6, CMVN) with `language=ja`, `text_norm` on. Interims use greedy CTC; final lines use hotword CTC prefix-beam search when hotwords are set. A confidence and event-tag gate filters silence, BGM, applause, laughter, and other non-speech tags. Output is NFKC-normalised, tags stripped, and Japanese inter-character spaces removed.
- **Committer** re-decodes the anchored window every 500 ms (adapting up to 1200 ms when decode RTF climbs) while speech continues, commits only the longest common prefix minus a 4-character holdback, and rewrites one line per utterance (`GROW` / `REVISE` / `INTERIM` / `FINAL`). Every decode is serialised through one promise chain so a late tick can't overwrite a finished line.
- **Backpressure** caps the PCM queue at 20 chunks (~0.5 s). If VAD falls behind realtime the oldest queued chunk is dropped, because stale audio cannot reduce lag by being decoded later; the dropped duration is charged into the latency telemetry so `audioLagMs` stays truthful.
- **Service worker** relays messages, re-injects the overlay when a tab finishes navigating (persisting state and overlay settings across MV3 worker restarts), and schedules offscreen teardown via `chrome.alarms` 5 minutes after the session goes idle.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest, permissions, CSP, cross-origin isolation headers |
| `constants.js` | Shared message types, session states, defaults, and storage keys |
| `overlay.css` | Injected subtitle overlay stylesheet |
| `core/ring-buffer.js` | Circular Int16 PCM ring buffer (dual-export for tests) |
| `core/transcript-text.js` | Surrogate-safe LCP, Japanese spacing normalization, usability checks |
| `core/ctc-decoder.js` | Token parser, Aho-Corasick hotword trie, CTC beam/greedy decode, non-speech event gate |
| `service_worker.js` | Offscreen lifecycle, tab injection, message relay |
| `popup.html` / `popup.js` / `popup.css` | Controls, persisted settings, status, diagnostics copy |
| `offscreen.html` / `offscreen.js` | Capture, VAD, inference, committer |
| `diagnostics.js` | Bounded event ring, timings, and the report renderer shared by all contexts |
| `audio-worklet.js` | Filter, resample, Int16 chunking |
| `sensevoice-frontend.js` | fbank + LFR + CMVN |
| `contentScript.js` | Overlay, video-rect anchoring, drag/close, telemetry |
| `test/core.test.mjs` | Zero-dependency Node unit tests (`node --test`) |
| `models/sensevoice/` | int8 model, tokens, frontend config (LFS) |
| `lib/` | ONNX Runtime Web 1.21, Silero VAD (LFS) |
| `package.ps1` | Builds the store zip from a strict allowlist and validates it |

## Errors

`CAPTURE_DENIED`, `NO_AUDIO_TRACK`, `WRONG_CAPTURE_SOURCE` (you shared the extension's own page), `START_FAILED`, `AUDIO_PROCESS_ERROR`. The popup shows the code and message, and the offscreen document is torn down.

For anything that is not self-explanatory, press **Copy diagnostics** in the popup and paste the result. It carries the version, hardware capabilities, state machine, decode timings, VAD counters and the last 60 log lines — enough to diagnose without a second round-trip. What it contains, what it deliberately excludes, and how to read it: [`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md).

## Telemetry

The content script keeps the last 1000 committer events in memory, in the extension's isolated world only. There is no page-world bridge on purpose: an inline script exposing `getStats()` / `downloadCsv()` would be readable by every page script and would hand pages a page-triggered download capability, so none is created.

To inspect it, open DevTools on the page, switch the JavaScript context to the extension (Chrome 130+: the "JavaScript context: Extension" entry), then:

```js
__dgTelemetry.getStats()     // percentiles for FINAL lines
__dgTelemetry.downloadCsv()  // raw events as CSV
```

It reports ASR time, end-to-end latency, audio backlog, and sound-to-subtitle delay. Percentiles cover `FINAL` rows only; interim decodes are in the CSV but not in the summary.

## Known limitations

- First subtitle for an utterance is timed by `scheduleFirstTick`, which targets the instant the 1.0 s minimum window exists under the anchor (~604 ms after the utterance opens) rather than the next cadence boundary. At 500 ms a grid-only timer would have waited 1000 ms, and at 750 ms it waited 750 ms, so the exact scheduler is what makes the shorter tick a gain. Measured end-to-end figures for the 500 ms A/B are still pending.
- The 8 s cap can cut a long continuous sentence.
- A misrecognition that survives prefix agreement stays on screen until the utterance ends.
- Short interjections (`あ。`, `はい。`) are the main hallucination residue.
- Overlay re-injection after navigation needs host access to the new origin. The `activeTab` grant covers the tab you pressed Start on; navigating to a different site drops the overlay until you press Start again or pre-grant that site.

## Model licence

`models/sensevoice/LICENSE` points to the FunASR licence. Review it before redistributing the model.
