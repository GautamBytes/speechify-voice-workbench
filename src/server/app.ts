import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { DICTATION_FIXTURES } from "../shared/dictationClassifier.js";
import type {
  SpeechChunkSsePayload,
  SpeechDoneSsePayload,
  StreamScenario,
  StreamSentenceFixture
} from "../shared/types.js";
import { REPO_ROOT, SpeechifyWorkbenchStore } from "./db.js";

function formatSseEvent(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function buildScenarioChunks(
  store: SpeechifyWorkbenchStore,
  scenario: StreamScenario
): SpeechChunkSsePayload[] {
  const sentences: StreamSentenceFixture[] = store.getStreamFixtures();
  const chunks: SpeechChunkSsePayload[] = [];

  for (let i = 0; i < sentences.length; i += 1) {
    const s = sentences[i];
    const audioPath = store.getAudioFilePath(s.audioFilename);
    const audioBase64 = audioPath ? fs.readFileSync(audioPath).toString("base64") : "";
    const isLast = i === sentences.length - 1;

    if (scenario === "marks_only_final_chunk" && isLast && s.words.length > 1) {
      const headWords = s.words.slice(0, -1);
      const tailWord = s.words[s.words.length - 1];
      chunks.push({
        audio_data: audioBase64,
        speech_marks: {
          type: "sentence",
          start: s.startChar,
          end: headWords[headWords.length - 1].end,
          start_time: s.startTimeMs,
          end_time: headWords[headWords.length - 1].end_time,
          value: headWords.map((w) => w.value).join(" "),
          chunks: headWords
        },
        _harnessChunkIndex: i,
        _harnessSentenceId: s.sentenceId,
        _harnessMarksOnly: false
      });

      // Trailing marks-only event: audio_data is empty string, carrying the final word mark.
      chunks.push({
        audio_data: "",
        speech_marks: {
          type: "sentence",
          start: tailWord.start,
          end: tailWord.end,
          start_time: tailWord.start_time,
          end_time: tailWord.end_time,
          value: tailWord.value,
          chunks: [tailWord]
        },
        _harnessChunkIndex: i + 1,
        _harnessSentenceId: s.sentenceId,
        _harnessMarksOnly: true
      });
    } else {
      chunks.push({
        audio_data: audioBase64,
        speech_marks: {
          type: "sentence",
          start: s.startChar,
          end: s.endChar,
          start_time: s.startTimeMs,
          end_time: s.endTimeMs,
          value: s.text,
          chunks: s.words
        },
        _harnessChunkIndex: i,
        _harnessSentenceId: s.sentenceId,
        _harnessMarksOnly: false
      });
    }
  }

  return chunks;
}

export function createApp(store: SpeechifyWorkbenchStore): Express {
  const app = express();
  app.use(express.json({ limit: "4mb" }));

  // Local loopback CORS for unpacked extension content script talking to local audit endpoint if needed
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (
      origin &&
      (origin.startsWith("http://127.0.0.1") ||
        origin.startsWith("http://localhost") ||
        origin.startsWith("chrome-extension://"))
    ) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Harness-Resume-After-Chunk,X-Harness-Attempt");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: "speechify-voice-workbench",
      audioEngine: store.getAudioEngine(),
      dbPath: store.dbPath
    });
  });

  app.post("/api/reset", (_req: Request, res: Response) => {
    store.resetDemo();
    res.json({
      ok: true,
      pdf: store.getPdfWorkbench(),
      runs: store.listStreamRuns(),
      dictationEvents: store.listDictationEvents()
    });
  });

  // ===========================================================================
  // Demo 1: Local Mock of Speechify POST /v1/audio/stream/with-timestamps
  // ===========================================================================
  const handleStreamWithTimestamps = async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      scenario?: StreamScenario;
      _harnessDelayMs?: number;
      _harnessDropAfter?: number;
      input?: string;
      voice_id?: string;
      audio_format?: string;
    };

    const { _harnessDelayMs: delayMs = 0, _harnessDropAfter: dropAfter = 2 } = body;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2000 || ![1, 2].includes(dropAfter)) {
      res.status(400).json({ error: "Choose 0–2000 ms of delay and drop after sentence 1 or 2." });
      return;
    }
    const rawScenario = body.scenario;
    const scenario: StreamScenario =
      rawScenario === "mid_stream_disconnect" || rawScenario === "marks_only_final_chunk"
        ? rawScenario
        : "normal";

    const resumeHeader = req.header("X-Harness-Resume-After-Chunk");
    const resumeAfterChunk =
      resumeHeader !== undefined && /^-?\d+$/.test(resumeHeader.trim())
        ? Number.parseInt(resumeHeader.trim(), 10)
        : -1;

    const attemptHeader = req.header("X-Harness-Attempt");
    const attempt =
      attemptHeader !== undefined && /^\d+$/.test(attemptHeader.trim())
        ? Number.parseInt(attemptHeader.trim(), 10)
        : 1;

    const chunks = buildScenarioChunks(store, scenario);
    const totalChars = store
      .getStreamFixtures()
      .map((s) => s.text)
      .join(" ").length;

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const startIdx = Math.max(0, resumeAfterChunk + 1);
    const shouldDrop =
      scenario === "mid_stream_disconnect" && attempt === 1 && resumeAfterChunk < 0;

    for (let idx = startIdx; idx < chunks.length; idx += 1) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (res.writableEnded || res.destroyed) {
        return;
      }
      res.write(formatSseEvent("speech.chunk", chunks[idx]));

      // No `speech.done` event is emitted before closing, forcing client reconnect handling.
      if (shouldDrop && idx + 1 === dropAfter) {
        res.end();
        return;
      }

      // Small spacing so SSE frames arrive distinctly in browser streaming readers
      await new Promise((resolve) => setTimeout(resolve, 18));
    }

    const donePayload: SpeechDoneSsePayload = {
      billable_characters_count: totalChars,
      audio_format: "wav",
      model: "simba-3.5",
      _harnessScenario: scenario
    };
    res.write(formatSseEvent("speech.done", donePayload));
    res.end();
  };

  app.post("/v1/audio/stream/with-timestamps", handleStreamWithTimestamps);
  app.post("/api/v1/audio/stream/with-timestamps", handleStreamWithTimestamps);

  app.get("/api/stream/fixture", (_req: Request, res: Response) => {
    const sentences = store.getStreamFixtures();
    const allWords = sentences.flatMap((s) => s.words);
    res.json({
      endpoint: "/v1/audio/stream/with-timestamps",
      audioEngine: store.getAudioEngine(),
      fullText: sentences.map((s) => s.text).join(" "),
      sentences,
      expectedSentenceOrder: sentences.map((s) => s.sentenceId),
      expectedFinalWord: allWords[allWords.length - 1]?.value ?? "",
      totalExpectedWords: allWords.length,
      recentRuns: store.listStreamRuns(15)
    });
  });

  app.get("/api/stream/runs", (_req: Request, res: Response) => {
    res.json({ runs: store.listStreamRuns(20) });
  });

  app.post("/api/stream/runs", (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const scenario = body.scenario as StreamScenario;
    const clientMode = body.clientMode as "broken" | "corrected";
    if (
      !["normal", "mid_stream_disconnect", "marks_only_final_chunk"].includes(scenario) ||
      !["broken", "corrected"].includes(clientMode)
    ) {
      res.status(400).json({ error: "Invalid scenario or clientMode." });
      return;
    }

    const saved = store.recordStreamRun({
      scenario,
      clientMode,
      httpStatus: Number(body.httpStatus ?? 200),
      expectedSentenceOrder: Array.isArray(body.expectedSentenceOrder)
        ? (body.expectedSentenceOrder as string[])
        : [],
      observedSentenceOrder: Array.isArray(body.observedSentenceOrder)
        ? (body.observedSentenceOrder as string[])
        : [],
      expectedFinalWord: String(body.expectedFinalWord ?? ""),
      observedFinalHighlightWord:
        body.observedFinalHighlightWord === null || body.observedFinalHighlightWord === undefined
          ? null
          : String(body.observedFinalHighlightWord),
      totalExpectedWords: Number(body.totalExpectedWords ?? 0),
      totalHighlightedWords: Number(body.totalHighlightedWords ?? 0),
      confirmedChunkIndex:
        typeof body.confirmedChunkIndex === "number" ? body.confirmedChunkIndex : -1,
      passed: Boolean(body.passed),
      playbackFailures: Array.isArray(body.playbackFailures)
        ? (body.playbackFailures as string[])
        : [],
      timestampFailures: Array.isArray(body.timestampFailures)
        ? (body.timestampFailures as string[])
        : [],
      failures: Array.isArray(body.failures) ? (body.failures as string[]) : [],
      trace: Array.isArray(body.trace) ? (body.trace as never[]) : []
    });

    res.status(201).json({ run: saved, recentRuns: store.listStreamRuns(15) });
  });

  // ===========================================================================
  // Demo 2: Reading Order Repair (Two-Column PDF + Stable Anchor Persistence)
  // ===========================================================================
  app.get("/api/pdf/workbench", (_req: Request, res: Response) => {
    res.json(store.getPdfWorkbench());
  });

  app.post("/api/pdf/state", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      orderMode?: "row" | "column" | "custom";
      skipHeaderFooter?: boolean;
      customBlockOrder?: string[];
      activeBlockId?: string;
      activeWordIndex?: number;
      activeCharOffset?: number;
    };
    const updated = store.updatePdfReadingState(body);
    res.json(updated);
  });

  app.get("/api/pdf/dyslexia-study.pdf", (_req: Request, res: Response) => {
    const pdfPath = store.getPdfFilePath();
    if (!fs.existsSync(pdfPath)) {
      res.status(404).json({ error: "Synthetic PDF fixture missing." });
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'inline; filename="dyslexia_study_two_column.pdf"');
    res.sendFile(pdfPath);
  });

  app.get("/api/audio/:filename", (req: Request, res: Response) => {
    const audioPath = store.getAudioFilePath(String(req.params.filename ?? ""));
    if (!audioPath) {
      res.status(404).json({ error: "Audio fixture not found." });
      return;
    }
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(audioPath);
  });

  // ===========================================================================
  // Demo 3: Dictation Review Fixtures & Local Audit Log
  // ===========================================================================
  app.get("/api/dictation/fixtures", (_req: Request, res: Response) => {
    res.json({
      fixtures: DICTATION_FIXTURES,
      events: store.listDictationEvents(20)
    });
  });

  app.post("/api/dictation/audit", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saved = store.recordDictationEvent({
      fixtureId: String(body.fixtureId ?? "unknown"),
      targetFieldId: String(body.targetFieldId ?? "unknown"),
      action: String(body.action ?? "UNKNOWN"),
      outcome: String(body.outcome ?? "UNKNOWN"),
      insertedText: String(body.insertedText ?? "")
    });
    res.status(201).json({ event: saved, events: store.listDictationEvents(20) });
  });

  // ===========================================================================
  // Serve Built React Client (Production Mode)
  // ===========================================================================
  const clientDistDir = path.join(REPO_ROOT, "dist", "client");
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get("/{*splat}", (req: Request, res: Response, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/v1/")) {
        next();
        return;
      }
      res.sendFile(path.join(clientDistDir, "index.html"));
    });
  }

  return app;
}
