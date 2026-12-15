# Speechify Voice Workbench

An independent TypeScript prototype for testing three moments when an audio product can lose the listener’s intent. Runs on loopback with local WAV clips, a synthetic research brief and draft-only text fields. Requires no Speechify API key, microphone or cloud transcription.

## Start locally

Use Node.js 24, npm and a current Chromium browser.

```sh
npm ci
npm run build
npm start
```

Open [the workbench](http://127.0.0.1:4410). The top navigation selects a workflow and keeps it selected on reload. **Reset** clears local demo records. Set `SPEECHIFY_WORKBENCH_DB` to a separate SQLite path to isolate a session.

For the full [Dictation](http://127.0.0.1:4410/?view=dictation) workflow, load `dist/extension` as an unpacked extension in a dedicated Chromium development profile, then reload the page. The Manifest V3 content script is limited to HTTP localhost and 127.0.0.1. Without the extension you can still compare your own transcripts.

## 1. Dictation review

Choose **Dictate sample** in the email draft. The review shows a spoken $1,250 and a proposed $1,520, highlights the changed text and can play back the original audio. Switch to chat to pause insertion. Changing the cursor, editing the draft or replacing its DOM node requires recovery or discard.

The [classifier](src/shared/dictationClassifier.ts) compares supported amounts, dates, quantities and negative instructions. It lets recognized formatting changes through, asks for confirmation of explicit self-corrections and holds other wording changes for review. This is a conservative English rule set. It can flag harmless paraphrases and cannot determine every possible meaning change. Custom text stays in the browser. Sample decisions are recorded locally.

![Amount review](docs/screenshots/03-dictation-review-extension.png)

## 2. Streaming sandbox

Select **Mid-stream disconnect**, play the broken client and repeat with the corrected client. Compare the observed sentence order, the waveform, the first playback start and the words highlighted during playback. Change the disconnect boundary or chunk delay to reproduce other conditions. **Marks-only final chunk** tests a final timestamp arriving separately from the audio.

The [local server](src/server/app.ts) simulates [Speechify’s timestamp stream](https://docs.speechify.ai/build/api-reference/v1/audio/stream/with-timestamps). The retry headers, delay controls and fields prefixed with `_harness` belong to this simulator. The corrected client uses known fixture boundaries. Timing measures browser scheduling and local playback, not network service performance. The checks do not measure physical speaker output.

![Streaming results](docs/screenshots/01-streaming-api-sandbox.png)

## 3. PDF reading order

Select **Repair order** on the [PDF reader](http://127.0.0.1:4410/?view=pdf). Compare the numbered path, skip the running header and footer, then select a word and play. Drag a section or use the arrow controls to change the sequence. SQLite saves the sample order and the active block, word and character offset. The sample’s text and figures are fictional.

**Open PDF** uses PDF.js locally. It processes the first selectable-text page of files up to 15 MB, with a limit of 1,800 words. The [layout heuristic](src/client/pdfLayout.ts) estimates a gutter on one- and two-column pages. Tables, sidebars and complex pages can need manual adjustment. Imported pages stay in memory and require an installed local English voice for narration. Scanned pages need OCR elsewhere.

![Repaired sequence](docs/screenshots/02-reading-order-repair.png)

## Verification

```sh
npm run typecheck
npm test
npm run build
npm run verify:browser
```

Set `CHROME_BIN` to a Chrome for Testing or Chromium executable supporting unpacked extensions. The browser suite uses a temporary profile and database, refreshes the screenshots, and checks playback failures, missing highlights, PDF restoration and import, keyboard review, focus changes and responsive layouts. Override its test port with `VERIFY_PORT`.

The 14 WAV clips ship with the project. Word positions for the bundled stream and sample PDF were estimated from offline Whisper DTW token timings, grouped into displayed words. Rebuilding the project validates the existing fixtures. Explicit regeneration with `npm run generate:fixtures` replaces them. It reuses alignments only for matching audio hashes. Different recordings use duration estimates. If the macOS voice is unavailable the generator can fall back to tones. Use `npm run generate:fixtures -- --strict-say` to require speech.

## Product references

[Testing Speechify safely](https://docs.speechify.ai/build/guides/get-started/testing-safely) · [Voice Typing](https://speechify.com/voice-typing-dictation/) · [PDF audio reader](https://speechify.com/blog/pdf-audio-reader/)
