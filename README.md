# Speechify Voice Workbench

> **Independent Speechify-Inspired Local Prototype.** Built strictly locally with synthetic documents, offline local WAV speech fixtures, loopback services, and SQLite WAL. Makes zero live API calls, zero cloud transcription requests, and zero outbound network requests.

One standalone TypeScript workbench demonstrating three product & engineering proposals aligned with Speechify’s public developer roadmap, PDF accessibility workflows, and cross-app Voice Typing:

1. **Streaming API Sandbox (Lead Demo):** Local deterministic mock of Speechify’s `POST /v1/audio/stream/with-timestamps` SSE contract streaming real playable WAV audio and word timestamps. Exposes two client playback failures that `HTTP 200` hides — repeated audio after a mid-stream disconnect and dropped final highlights on a marks-only trailing chunk — then proves the corrected client fixes both in a unified server + audio + highlight trace.
2. **Reading Order Repair (PDF Accessibility Demo):** Visual two-column reading-order editor over a real local synthetic PDF (`fixtures/pdfs/dyslexia_study_two_column.pdf`). Makes the cross-gutter jump audible in Row Order, repairs it to Column Order (or keyboard-reordered Custom Order), skips running headers/footers while keeping meaningful inline text `(n = 412)`, and persists both the repaired order and a stable source listening anchor (`blockId + wordIndex + charOffset`) in SQLite across reload.
3. **Dictation Review (Real Unpacked Chrome Manifest V3 Extension):** Loadable MV3 extension (`dist/extension`) with site access restricted strictly to `http://127.0.0.1/*` and `http://localhost/*`. Fast-paths ordinary filler/punctuation cleanup directly into a local mock composer, holds material semantic rewrites (`$1,250 → $1,520`, negation flip, date shift) with local WAV audio read-back, distinguishes spoken self-correction (`$4,000 → $4,500`) from a rewrite error, and enforces focus-switch isolation plus target-drift recovery if the bound field changes while a review is pending.

---

## Architecture

- **Frontend:** React 19 + TypeScript + Vite (`src/client/`), locally bundled `@fontsource/inter` and `@fontsource/jetbrains-mono` (zero external font/CDN requests).
- **Backend:** Node.js + Express 5 (`src/server/`), SQLite WAL via `node:sqlite` (`DatabaseSync`), deterministic reset (`POST /api/reset`, `npm run reset`).
- **Offline Fixtures:** `fixtures/` holds the pre-validated 14 local 16 kHz mono WAV speech clips (`fixtures/audio/*.wav`), the two-column synthetic PDF (`fixtures/pdfs/dyslexia_study_two_column.pdf`), and word-level timing metadata (`fixtures/manifest.json`). Normal builds (`npm run build`) run `npm run validate:fixtures` to verify non-empty audio frames and valid timestamp ranges without overwriting bundled fixtures. Explicit regeneration (`npm run generate:fixtures`) stages into a temporary directory and validates every WAV, PDF, and timestamp before replacing `fixtures/`.
- **Chrome MV3 Extension:** `src/extension/` compiled with `esbuild` via `npm run build:extension` into `dist/extension/` alongside `manifest.json`, `content.css`, and bundled `audio/dictation_*.wav` read-back clips.

---

## Quick Start

```bash
npm install
npm run build
HOST=127.0.0.1 PORT=4410 SPEECHIFY_WORKBENCH_DB=/tmp/speechify-demo.sqlite npm start
```

Open **`http://127.0.0.1:4410`** in Chrome or Chromium.

To reset the demo database deterministically:

```bash
SPEECHIFY_WORKBENCH_DB=/tmp/speechify-demo.sqlite npm run reset
```

(Or click **Reset Demo State** in the top-right header.)

---

## Loading the Unpacked Chrome Manifest V3 Extension

1. Run `npm run build` (or `npm run build:extension`) so `dist/extension/` is fresh.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked**.
5. Select the directory:
   ```text
   <repo-root>/dist/extension
   ```
6. Open or reload **`http://127.0.0.1:4410`**, click the **3. Dictation Review** tab, and confirm the badge reads **`MV3 Extension Loaded & Active`** and the floating **`Speechify Dictation Review`** dock appears at the bottom-right.

**Permission Scope:** `dist/extension/manifest.json` requests `permissions: []` and restricts `content_scripts` and `web_accessible_resources` strictly to `http://127.0.0.1/*` and `http://localhost/*`.

---

## Verification Commands

```bash
npm run typecheck
npm test
npm run build
npm run verify:browser
```

---

## Public References

- Speechify Build API Testing Safely (planned test mode): https://docs.speechify.ai/build/guides/get-started/testing-safely
- Speechify Streaming TTS with Timestamps (`POST /v1/audio/stream/with-timestamps`): https://docs.speechify.ai/build/api-reference/v1/audio/stream/with-timestamps
- Speechify PDF Audio Reader: https://speechify.com/blog/pdf-audio-reader/
- Speechify Voice Typing Dictation: https://speechify.com/voice-typing-dictation/

---

## Local Test Harness Disclosure & Limitations

- **Harness-only SSE fields/headers:** Reconnect simulation (`X-Harness-Attempt`, `X-Harness-Resume-After-Chunk`) and trace annotations (`_harnessChunkIndex`, `_harnessSentenceId`, `_harnessMarksOnly`, `_harnessScenario`) belong strictly to the local test harness and are labeled `[Local Test Harness]` in the UI and trace.
- **Deterministic fixtures:** Speechify’s live voice models, cloud OCR, and live speech recognition are intentionally simulated with deterministic local audio, PDF, and transcript/rewrite fixtures so reviewers can reproduce every failure and fix offline with zero external dependencies.
