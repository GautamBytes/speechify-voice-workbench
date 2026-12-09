import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { SpeechifyWorkbenchStore } from "../src/server/db.js";
import {
  DICTATION_FIXTURES,
  evaluateDictationRewrite
} from "../src/shared/dictationClassifier.js";
import type { SpeechChunkSsePayload } from "../src/shared/types.js";
// @ts-expect-error ESM helper script without .d.ts
import { validateFixturesDir, validateWavBuffer, validateWordTimestamps } from "../scripts/validate-fixtures.mjs";

function parseSseBody(raw: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return frames;
}

describe("Speechify Voice Workbench — End-to-End Backend & Logic Suite", () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SpeechifyWorkbenchStore;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "speechify-wb-test-"));
    dbPath = path.join(tmpDir, "test.sqlite");
    store = new SpeechifyWorkbenchStore(dbPath);
    const app = createApp(store);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("1. Streaming API Sandbox (POST /v1/audio/stream/with-timestamps)", () => {
    it("streams valid SSE speech.chunk WAV audio, word timestamps, and speech.done for normal scenario", async () => {
      const res = await fetch(`${baseUrl}/v1/audio/stream/with-timestamps`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "normal" })
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).not.toContain("[DONE]");

      const frames = parseSseBody(text);
      const chunks = frames
        .filter((f) => f.event === "speech.chunk")
        .map((f) => f.data as SpeechChunkSsePayload);
      const doneFrames = frames.filter((f) => f.event === "speech.done");

      expect(chunks.map((c) => c._harnessSentenceId)).toEqual(["s1", "s2", "s3"]);
      expect(doneFrames).toHaveLength(1);
      for (const c of chunks) {
        const buf = Buffer.from(c.audio_data, "base64");
        expect(buf.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(c.speech_marks?.chunks.length).toBeGreaterThan(3);
      }
    });

    it("drops mid-stream without speech.done and honors confirmed boundary vs naive reconnect", async () => {
      // Attempt 1 drops after chunk 1 (s2)
      const first = await fetch(`${baseUrl}/v1/audio/stream/with-timestamps`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Harness-Attempt": "1" },
        body: JSON.stringify({ scenario: "mid_stream_disconnect" })
      });
      const firstFrames = parseSseBody(await first.text());
      expect(firstFrames.filter((f) => f.event === "speech.done")).toHaveLength(0);
      expect(
        firstFrames
          .filter((f) => f.event === "speech.chunk")
          .map((f) => (f.data as SpeechChunkSsePayload)._harnessSentenceId)
      ).toEqual(["s1", "s2"]);

      // Broken client reconnects from chunk 0 -> repeats s2
      const brokenReconnect = await fetch(`${baseUrl}/v1/audio/stream/with-timestamps`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Harness-Attempt": "2",
          "X-Harness-Resume-After-Chunk": "0"
        },
        body: JSON.stringify({ scenario: "mid_stream_disconnect" })
      });
      const brokenFrames = parseSseBody(await brokenReconnect.text());
      expect(
        brokenFrames
          .filter((f) => f.event === "speech.chunk")
          .map((f) => (f.data as SpeechChunkSsePayload)._harnessSentenceId)
      ).toEqual(["s2", "s3"]);

      // Corrected client reconnects from confirmed chunk 1 -> plays only s3 + speech.done
      const fixedReconnect = await fetch(`${baseUrl}/v1/audio/stream/with-timestamps`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Harness-Attempt": "2",
          "X-Harness-Resume-After-Chunk": "1"
        },
        body: JSON.stringify({ scenario: "mid_stream_disconnect" })
      });
      const fixedFrames = parseSseBody(await fixedReconnect.text());
      expect(
        fixedFrames
          .filter((f) => f.event === "speech.chunk")
          .map((f) => (f.data as SpeechChunkSsePayload)._harnessSentenceId)
      ).toEqual(["s3"]);
      expect(fixedFrames.filter((f) => f.event === "speech.done")).toHaveLength(1);
    });

    it("emits a marks-only final chunk carrying 'aligned.' with empty audio_data", async () => {
      const res = await fetch(`${baseUrl}/v1/audio/stream/with-timestamps`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "marks_only_final_chunk" })
      });
      const frames = parseSseBody(await res.text());
      const chunks = frames
        .filter((f) => f.event === "speech.chunk")
        .map((f) => f.data as SpeechChunkSsePayload);

      expect(chunks).toHaveLength(4);
      const lastChunk = chunks[3];
      expect(lastChunk.audio_data).toBe("");
      expect(lastChunk._harnessMarksOnly).toBe(true);
      expect(lastChunk.speech_marks?.chunks.map((w) => w.value)).toEqual(["aligned."]);
      expect(frames.filter((f) => f.event === "speech.done")).toHaveLength(1);
    });

    it("persists browser run verification results in SQLite WAL and refuses pass when playback failed", async () => {
      const saveRes = await fetch(`${baseUrl}/api/stream/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scenario: "marks_only_final_chunk",
          clientMode: "corrected",
          httpStatus: 200,
          expectedSentenceOrder: ["s1", "s2", "s3"],
          observedSentenceOrder: ["s1", "s2", "s3"],
          expectedFinalWord: "aligned.",
          observedFinalHighlightWord: "aligned.",
          totalExpectedWords: 25,
          totalHighlightedWords: 25,
          confirmedChunkIndex: 2,
          passed: true,
          playbackFailures: [],
          timestampFailures: [],
          failures: [],
          trace: []
        })
      });
      expect(saveRes.status).toBe(201);

      // Even if a faulty client tries to mark passed=true alongside a playback decode failure,
      // the server enforces passed=false and preserves separate failure lists + confirmedChunkIndex=-1
      const decodeFailRes = await fetch(`${baseUrl}/api/stream/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scenario: "normal",
          clientMode: "corrected",
          httpStatus: 200,
          expectedSentenceOrder: ["s1", "s2", "s3"],
          observedSentenceOrder: [],
          expectedFinalWord: "aligned.",
          observedFinalHighlightWord: null,
          totalExpectedWords: 25,
          totalHighlightedWords: 0,
          confirmedChunkIndex: -1,
          passed: true,
          playbackFailures: ["Audio decode failed for s1: EncodingError"],
          timestampFailures: ["Missed 25 expected word highlight(s)."],
          failures: [
            "Audio decode failed for s1: EncodingError",
            "Missed 25 expected word highlight(s)."
          ],
          trace: []
        })
      });
      expect(decodeFailRes.status).toBe(201);

      const reopened = new SpeechifyWorkbenchStore(dbPath);
      try {
        const runs = reopened.listStreamRuns();
        expect(runs).toHaveLength(2);
        expect(runs[0].passed).toBe(false);
        expect(runs[0].confirmedChunkIndex).toBe(-1);
        expect(runs[0].playbackFailures[0]).toContain("Audio decode failed");
        expect(runs[0].timestampFailures[0]).toContain("Missed 25");

        expect(runs[1].passed).toBe(true);
        expect(runs[1].confirmedChunkIndex).toBe(2);
        expect(runs[1].observedFinalHighlightWord).toBe("aligned.");
      } finally {
        reopened.close();
      }
    });

    it("rejects zero-frame WAVs and invalid timestamp ranges while validating bundled fixtures", () => {
      // Valid bundled fixtures pass
      const summary = validateFixturesDir();
      expect(summary.validatedWavCount).toBe(14);

      // Build a 44-byte zero-frame WAV (dataSize === 0)
      const zeroWav = Buffer.alloc(44);
      zeroWav.write("RIFF", 0);
      zeroWav.writeUInt32LE(36, 4);
      zeroWav.write("WAVE", 8);
      zeroWav.write("fmt ", 12);
      zeroWav.writeUInt32LE(16, 16);
      zeroWav.writeUInt16LE(1, 20);
      zeroWav.writeUInt16LE(1, 22);
      zeroWav.writeUInt32LE(16000, 24);
      zeroWav.writeUInt32LE(32000, 28);
      zeroWav.writeUInt16LE(2, 32);
      zeroWav.writeUInt16LE(16, 34);
      zeroWav.write("data", 36);
      zeroWav.writeUInt32LE(0, 40);

      expect(() => validateWavBuffer(zeroWav, "zero.wav")).toThrow(/zero-frame/i);

      // Invalid inverted timestamp range
      expect(() =>
        validateWordTimestamps(
          [{ value: "broken", start_time: 120, end_time: 100 }],
          0,
          500,
          "bad-range"
        )
      ).toThrow(/end_time/);

      // Overlapping word timestamps
      expect(() =>
        validateWordTimestamps(
          [
            { value: "first", start_time: 0, end_time: 200 },
            { value: "second", start_time: 150, end_time: 300 }
          ],
          0,
          500,
          "overlap"
        )
      ).toThrow(/overlaps/);
    });
  });

  describe("2. Reading Order Repair (Two-Column PDF + Stable Anchor Persistence)", () => {
    it("defaults to cross-gutter row order and repairs to column order while keeping listening anchor pinned", async () => {
      const initial = await (await fetch(`${baseUrl}/api/pdf/workbench`)).json();
      expect(initial.savedState.orderMode).toBe("row");
      expect(initial.orderedBlocks.map((b: { blockId: string }) => b.blockId)).toEqual([
        "blk_header",
        "blk_col1_a",
        "blk_col2_a",
        "blk_col1_b",
        "blk_col2_b",
        "blk_footer"
      ]);

      // Pin anchor to word #6 in blk_col1_a before switching reading order
      const pinned = await (
        await fetch(`${baseUrl}/api/pdf/state`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ activeBlockId: "blk_col1_a", activeWordIndex: 5 })
        })
      ).json();
      const pinnedCharOffset = pinned.savedState.activeCharOffset;
      expect(pinned.savedState.activeBlockId).toBe("blk_col1_a");
      expect(pinned.savedState.activeWordIndex).toBe(5);

      // Switch to column order and skip running header/footer
      const repaired = await (
        await fetch(`${baseUrl}/api/pdf/state`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ orderMode: "column", skipHeaderFooter: true })
        })
      ).json();

      expect(repaired.orderedBlocks.map((b: { blockId: string }) => b.blockId)).toEqual([
        "blk_col1_a",
        "blk_col1_b",
        "blk_col2_a",
        "blk_col2_b"
      ]);
      // Inline statistical detail (n = 412) MUST remain in narration
      expect(repaired.orderedBlocks[0].text).toContain("(n = 412)");
      // Anchor stayed pinned to the exact same block & word
      expect(repaired.savedState.activeBlockId).toBe("blk_col1_a");
      expect(repaired.savedState.activeWordIndex).toBe(5);
      expect(repaired.savedState.activeCharOffset).toBe(pinnedCharOffset);

      // Reopen SQLite store and confirm both order and anchor persisted
      const reopened = new SpeechifyWorkbenchStore(dbPath);
      try {
        const persisted = reopened.getPdfWorkbench();
        expect(persisted.savedState.orderMode).toBe("column");
        expect(persisted.savedState.skipHeaderFooter).toBe(true);
        expect(persisted.savedState.activeBlockId).toBe("blk_col1_a");
        expect(persisted.savedState.activeWordIndex).toBe(5);
        expect(persisted.savedState.activeCharOffset).toBe(pinnedCharOffset);
      } finally {
        reopened.close();
      }
    });

    it("serves real local synthetic PDF and spoken WAV audio fixtures", async () => {
      const pdfRes = await fetch(`${baseUrl}/api/pdf/dyslexia-study.pdf`);
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get("content-type")).toContain("application/pdf");
      const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
      expect(pdfBuf.subarray(0, 5).toString("ascii")).toBe("%PDF-");

      const wavRes = await fetch(`${baseUrl}/api/audio/pdf_blk_col1_a.wav`);
      expect(wavRes.status).toBe(200);
      expect(wavRes.headers.get("content-type")).toContain("audio/wav");
      const wavBuf = Buffer.from(await wavRes.arrayBuffer());
      expect(wavBuf.subarray(0, 4).toString("ascii")).toBe("RIFF");
    });
  });

  describe("3. Dictation Review Classifier & MV3 Extension Scope", () => {
    it("auto-inserts harmless filler/punctuation cleanup on fast path", () => {
      const f = DICTATION_FIXTURES.find((x) => x.id === "fast_path_cleanup")!;
      const decision = evaluateDictationRewrite(
        f.rawTranscript,
        f.polishedRewrite,
        f.safeOriginalCleaned
      );
      expect(decision.action).toBe("AUTO_INSERT");
      expect(decision.changes).toHaveLength(0);
    });

    it("holds material amount change ($1,250 -> $1,520), negation flip, and date shift", () => {
      const amount = DICTATION_FIXTURES.find((x) => x.id === "material_amount_error")!;
      const amountDecision = evaluateDictationRewrite(
        amount.rawTranscript,
        amount.polishedRewrite,
        amount.safeOriginalCleaned
      );
      expect(amountDecision.action).toBe("HOLD_FOR_REVIEW");
      expect(amountDecision.changes[0].kind).toBe("AMOUNT_CHANGED");
      expect(amountDecision.recommendedText).toContain("$1,250");

      const neg = DICTATION_FIXTURES.find((x) => x.id === "material_negation_flip")!;
      const negDecision = evaluateDictationRewrite(
        neg.rawTranscript,
        neg.polishedRewrite,
        neg.safeOriginalCleaned
      );
      expect(negDecision.action).toBe("HOLD_FOR_REVIEW");
      expect(negDecision.changes[0].kind).toBe("NEGATION_FLIPPED");
      expect(negDecision.recommendedText).toContain("Do not waive");

      const date = DICTATION_FIXTURES.find((x) => x.id === "material_date_change")!;
      const dateDecision = evaluateDictationRewrite(
        date.rawTranscript,
        date.polishedRewrite,
        date.safeOriginalCleaned
      );
      expect(dateDecision.action).toBe("HOLD_FOR_REVIEW");
      expect(dateDecision.changes[0].kind).toBe("DATE_CHANGED");
      expect(dateDecision.recommendedText).toContain("Thursday, June 18");
    });

    it("distinguishes spoken self-correction ($4,000 -> $4,500) from a rewrite error", () => {
      const selfCorr = DICTATION_FIXTURES.find((x) => x.id === "spoken_self_correction")!;
      const decision = evaluateDictationRewrite(
        selfCorr.rawTranscript,
        selfCorr.polishedRewrite,
        selfCorr.safeOriginalCleaned
      );
      expect(decision.action).toBe("CONFIRM_SELF_CORRECTION");
      expect(decision.changes[0].kind).toBe("SPOKEN_SELF_CORRECTION");
      expect(decision.recommendedText).toBe("Set the budget to $4,500.");
    });

    it("restricts Chrome MV3 manifest strictly to local loopback hosts with zero broad permissions", () => {
      const manifestPath = path.resolve("src/extension/manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        manifest_version: number;
        permissions: string[];
        content_scripts: Array<{ matches: string[] }>;
      };
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.permissions).toEqual([]);
      expect(manifest.content_scripts[0].matches).toEqual([
        "http://127.0.0.1/*",
        "http://localhost/*"
      ]);
    });
  });
});
