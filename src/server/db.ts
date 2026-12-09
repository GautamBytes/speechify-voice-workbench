import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type {
  PdfOrderMode,
  PdfReadingBlock,
  PdfReadingSavedState,
  PdfWorkbenchPayload,
  StreamClientMode,
  StreamRunSummary,
  StreamScenario,
  StreamSentenceFixture,
  StreamTraceEntry
} from "../shared/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot(): string {
  const candidates = [
    path.resolve(__dirname, "../.."),
    path.resolve(__dirname, "../../.."),
    process.cwd()
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "fixtures", "manifest.json"))) {
      return dir;
    }
  }
  return path.resolve(__dirname, "../..");
}

export const REPO_ROOT = resolveRepoRoot();
export const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");
export const AUDIO_DIR = path.join(FIXTURES_DIR, "audio");
export const PDF_DIR = path.join(FIXTURES_DIR, "pdfs");
export const DEFAULT_DB_PATH = path.join(REPO_ROOT, "data", "speechify-workbench.sqlite");
export const PDF_DOCUMENT_ID = "doc_dyslexia_study_2026";

interface FixtureManifest {
  generatedAt: string;
  audioEngine: string;
  streamFixtures: StreamSentenceFixture[];
  pdfBlocks: PdfReadingBlock[];
}

export interface DictationAuditEvent {
  eventId: string;
  fixtureId: string;
  targetFieldId: string;
  action: string;
  outcome: string;
  insertedText: string;
  recordedAt: string;
}

export interface StreamRunWithTrace extends StreamRunSummary {
  trace: StreamTraceEntry[];
}

export function computeOrderedPdfBlocks(
  blocks: PdfReadingBlock[],
  state: Pick<PdfReadingSavedState, "orderMode" | "skipHeaderFooter" | "customBlockOrder">
): PdfReadingBlock[] {
  let ordered: PdfReadingBlock[];

  if (state.orderMode === "row") {
    ordered = [...blocks].sort((a, b) => {
      if (a.rowIndex !== b.rowIndex) return a.rowIndex - b.rowIndex;
      return a.column - b.column;
    });
  } else if (state.orderMode === "column") {
    const header = blocks.filter((b) => b.kind === "header");
    const col1 = blocks
      .filter((b) => b.kind === "body" && b.column === 1)
      .sort((a, b) => a.rowIndex - b.rowIndex);
    const col2 = blocks
      .filter((b) => b.kind === "body" && b.column === 2)
      .sort((a, b) => a.rowIndex - b.rowIndex);
    const footer = blocks.filter((b) => b.kind === "footer");
    ordered = [...header, ...col1, ...col2, ...footer];
  } else {
    const byId = new Map(blocks.map((b) => [b.blockId, b]));
    const seen = new Set<string>();
    ordered = [];
    for (const id of state.customBlockOrder) {
      const blk = byId.get(id);
      if (blk && !seen.has(id)) {
        ordered.push(blk);
        seen.add(id);
      }
    }
    for (const blk of blocks) {
      if (!seen.has(blk.blockId)) {
        ordered.push(blk);
        seen.add(blk.blockId);
      }
    }
  }

  if (state.skipHeaderFooter) {
    ordered = ordered.filter((b) => b.kind === "body");
  }

  return ordered;
}

export class SpeechifyWorkbenchStore {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly manifest: FixtureManifest;

  constructor(dbPath: string = process.env.SPEECHIFY_WORKBENCH_DB || DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const manifestPath = path.join(FIXTURES_DIR, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `Fixture manifest missing at ${manifestPath}. Run "npm run generate:fixtures" first.`
      );
    }
    this.manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FixtureManifest;

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
    this.ensureSeeded();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS stream_runs (
        run_id TEXT PRIMARY KEY,
        scenario TEXT NOT NULL,
        client_mode TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        expected_sentence_order_json TEXT NOT NULL,
        observed_sentence_order_json TEXT NOT NULL,
        expected_final_word TEXT NOT NULL,
        observed_final_highlight_word TEXT,
        total_expected_words INTEGER NOT NULL,
        total_highlighted_words INTEGER NOT NULL,
        confirmed_chunk_index INTEGER NOT NULL DEFAULT -1,
        passed INTEGER NOT NULL,
        playback_failures_json TEXT NOT NULL DEFAULT '[]',
        timestamp_failures_json TEXT NOT NULL DEFAULT '[]',
        failures_json TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pdf_reading_state (
        document_id TEXT PRIMARY KEY,
        order_mode TEXT NOT NULL,
        skip_header_footer INTEGER NOT NULL,
        custom_block_order_json TEXT NOT NULL,
        active_block_id TEXT NOT NULL,
        active_word_index INTEGER NOT NULL,
        active_char_offset INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dictation_events (
        event_id TEXT PRIMARY KEY,
        fixture_id TEXT NOT NULL,
        target_field_id TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        inserted_text TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `);

    // Additive migration for databases created before separate playback/timestamp failure columns
    const cols = this.db.prepare("PRAGMA table_info(stream_runs)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("confirmed_chunk_index")) {
      this.db.exec("ALTER TABLE stream_runs ADD COLUMN confirmed_chunk_index INTEGER NOT NULL DEFAULT -1;");
    }
    if (!colNames.has("playback_failures_json")) {
      this.db.exec("ALTER TABLE stream_runs ADD COLUMN playback_failures_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!colNames.has("timestamp_failures_json")) {
      this.db.exec("ALTER TABLE stream_runs ADD COLUMN timestamp_failures_json TEXT NOT NULL DEFAULT '[]';");
    }
  }

  private defaultCustomOrder(): string[] {
    return computeOrderedPdfBlocks(this.manifest.pdfBlocks, {
      orderMode: "row",
      skipHeaderFooter: false,
      customBlockOrder: []
    }).map((b) => b.blockId);
  }

  private ensureSeeded(): void {
    const existing = this.db
      .prepare("SELECT document_id FROM pdf_reading_state WHERE document_id = ?")
      .get(PDF_DOCUMENT_ID) as { document_id: string } | undefined;

    if (!existing) {
      this.insertDefaultPdfState();
    }
  }

  private insertDefaultPdfState(): void {
    const now = new Date().toISOString();
    const defaultOrder = this.defaultCustomOrder();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pdf_reading_state (
          document_id,
          order_mode,
          skip_header_footer,
          custom_block_order_json,
          active_block_id,
          active_word_index,
          active_char_offset,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        PDF_DOCUMENT_ID,
        "row",
        0,
        JSON.stringify(defaultOrder),
        "blk_col1_a",
        0,
        0,
        now
      );
  }

  public resetDemo(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM stream_runs");
      this.db.exec("DELETE FROM dictation_events");
      this.insertDefaultPdfState();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public getStreamFixtures(): StreamSentenceFixture[] {
    return this.manifest.streamFixtures;
  }

  public getAudioEngine(): string {
    return this.manifest.audioEngine;
  }

  public getPdfBlocks(): PdfReadingBlock[] {
    return this.manifest.pdfBlocks;
  }

  public getAudioFilePath(filename: string): string | null {
    if (!/^[a-zA-Z0-9._-]+\.wav$/.test(filename)) {
      return null;
    }
    const candidate = path.resolve(AUDIO_DIR, filename);
    if (!candidate.startsWith(path.resolve(AUDIO_DIR) + path.sep)) {
      return null;
    }
    return fs.existsSync(candidate) ? candidate : null;
  }

  public getPdfFilePath(): string {
    return path.join(PDF_DIR, "dyslexia_study_two_column.pdf");
  }

  public recordStreamRun(input: {
    scenario: StreamScenario;
    clientMode: StreamClientMode;
    httpStatus: number;
    expectedSentenceOrder: string[];
    observedSentenceOrder: string[];
    expectedFinalWord: string;
    observedFinalHighlightWord: string | null;
    totalExpectedWords: number;
    totalHighlightedWords: number;
    confirmedChunkIndex?: number;
    passed: boolean;
    playbackFailures?: string[];
    timestampFailures?: string[];
    failures: string[];
    trace: StreamTraceEntry[];
  }): StreamRunWithTrace {
    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const recordedAt = new Date().toISOString();
    const playbackFailures = input.playbackFailures ?? [];
    const timestampFailures = input.timestampFailures ?? [];
    const combinedFailures =
      input.failures.length > 0 ? input.failures : [...playbackFailures, ...timestampFailures];
    const effectivePassed =
      Boolean(input.passed) &&
      playbackFailures.length === 0 &&
      timestampFailures.length === 0 &&
      combinedFailures.length === 0;
    const confirmedChunkIndex =
      typeof input.confirmedChunkIndex === "number" && Number.isFinite(input.confirmedChunkIndex)
        ? Math.floor(input.confirmedChunkIndex)
        : -1;

    this.db
      .prepare(
        `INSERT INTO stream_runs (
          run_id, scenario, client_mode, http_status,
          expected_sentence_order_json, observed_sentence_order_json,
          expected_final_word, observed_final_highlight_word,
          total_expected_words, total_highlighted_words,
          confirmed_chunk_index, passed,
          playback_failures_json, timestamp_failures_json, failures_json,
          trace_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        runId,
        input.scenario,
        input.clientMode,
        input.httpStatus,
        JSON.stringify(input.expectedSentenceOrder),
        JSON.stringify(input.observedSentenceOrder),
        input.expectedFinalWord,
        input.observedFinalHighlightWord,
        input.totalExpectedWords,
        input.totalHighlightedWords,
        confirmedChunkIndex,
        effectivePassed ? 1 : 0,
        JSON.stringify(playbackFailures),
        JSON.stringify(timestampFailures),
        JSON.stringify(combinedFailures),
        JSON.stringify(input.trace),
        recordedAt
      );

    return {
      runId,
      scenario: input.scenario,
      clientMode: input.clientMode,
      httpStatus: input.httpStatus,
      expectedSentenceOrder: input.expectedSentenceOrder,
      observedSentenceOrder: input.observedSentenceOrder,
      expectedFinalWord: input.expectedFinalWord,
      observedFinalHighlightWord: input.observedFinalHighlightWord,
      totalExpectedWords: input.totalExpectedWords,
      totalHighlightedWords: input.totalHighlightedWords,
      confirmedChunkIndex,
      passed: effectivePassed,
      playbackFailures,
      timestampFailures,
      failures: combinedFailures,
      trace: input.trace,
      recordedAt
    };
  }

  public listStreamRuns(limit = 20): StreamRunWithTrace[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM stream_runs ORDER BY rowid DESC LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      runId: String(r.run_id),
      scenario: r.scenario as StreamScenario,
      clientMode: r.client_mode as StreamClientMode,
      httpStatus: Number(r.http_status),
      expectedSentenceOrder: JSON.parse(String(r.expected_sentence_order_json)) as string[],
      observedSentenceOrder: JSON.parse(String(r.observed_sentence_order_json)) as string[],
      expectedFinalWord: String(r.expected_final_word),
      observedFinalHighlightWord:
        r.observed_final_highlight_word === null ? null : String(r.observed_final_highlight_word),
      totalExpectedWords: Number(r.total_expected_words),
      totalHighlightedWords: Number(r.total_highlighted_words),
      confirmedChunkIndex: Number(r.confirmed_chunk_index ?? -1),
      passed: Number(r.passed) === 1,
      playbackFailures: JSON.parse(String(r.playback_failures_json ?? "[]")) as string[],
      timestampFailures: JSON.parse(String(r.timestamp_failures_json ?? "[]")) as string[],
      failures: JSON.parse(String(r.failures_json)) as string[],
      trace: JSON.parse(String(r.trace_json)) as StreamTraceEntry[],
      recordedAt: String(r.recorded_at)
    }));
  }

  public getPdfReadingState(): PdfReadingSavedState {
    const row = this.db
      .prepare("SELECT * FROM pdf_reading_state WHERE document_id = ?")
      .get(PDF_DOCUMENT_ID) as Record<string, unknown> | undefined;

    if (!row) {
      this.insertDefaultPdfState();
      return this.getPdfReadingState();
    }

    return {
      documentId: String(row.document_id),
      orderMode: row.order_mode as PdfOrderMode,
      skipHeaderFooter: Number(row.skip_header_footer) === 1,
      customBlockOrder: JSON.parse(String(row.custom_block_order_json)) as string[],
      activeBlockId: String(row.active_block_id),
      activeWordIndex: Number(row.active_word_index),
      activeCharOffset: Number(row.active_char_offset),
      updatedAt: String(row.updated_at)
    };
  }

  public getPdfWorkbench(): PdfWorkbenchPayload {
    const savedState = this.getPdfReadingState();
    const blocks = this.manifest.pdfBlocks;
    const orderedBlocks = computeOrderedPdfBlocks(blocks, savedState);

    return {
      documentId: PDF_DOCUMENT_ID,
      title: "Two-Column Dyslexia Reading-Order Handout (Synthetic)",
      pdfFilename: "dyslexia_study_two_column.pdf",
      pdfUrl: "/api/pdf/dyslexia-study.pdf",
      blocks,
      savedState,
      orderedBlocks
    };
  }

  public updatePdfReadingState(patch: {
    orderMode?: PdfOrderMode;
    skipHeaderFooter?: boolean;
    customBlockOrder?: string[];
    activeBlockId?: string;
    activeWordIndex?: number;
    activeCharOffset?: number;
  }): PdfWorkbenchPayload {
    const current = this.getPdfReadingState();
    const blocks = this.manifest.pdfBlocks;
    const validIds = new Set(blocks.map((b) => b.blockId));

    const nextOrderMode: PdfOrderMode =
      patch.orderMode === "row" || patch.orderMode === "column" || patch.orderMode === "custom"
        ? patch.orderMode
        : current.orderMode;

    const nextSkip =
      typeof patch.skipHeaderFooter === "boolean"
        ? patch.skipHeaderFooter
        : current.skipHeaderFooter;

    let nextCustomOrder = current.customBlockOrder;
    if (Array.isArray(patch.customBlockOrder)) {
      const cleaned = patch.customBlockOrder.filter((id) => validIds.has(id));
      for (const blk of blocks) {
        if (!cleaned.includes(blk.blockId)) {
          cleaned.push(blk.blockId);
        }
      }
      nextCustomOrder = cleaned;
    }

    // Preserve the stable source anchor (blockId + wordIndex + charOffset) unless explicitly updated.
    let nextActiveBlockId =
      patch.activeBlockId && validIds.has(patch.activeBlockId)
        ? patch.activeBlockId
        : current.activeBlockId;

    let nextActiveWordIndex =
      typeof patch.activeWordIndex === "number" && Number.isFinite(patch.activeWordIndex)
        ? Math.max(0, Math.floor(patch.activeWordIndex))
        : current.activeWordIndex;

    let nextActiveCharOffset =
      typeof patch.activeCharOffset === "number" && Number.isFinite(patch.activeCharOffset)
        ? Math.max(0, Math.floor(patch.activeCharOffset))
        : current.activeCharOffset;

    const nextOrdered = computeOrderedPdfBlocks(blocks, {
      orderMode: nextOrderMode,
      skipHeaderFooter: nextSkip,
      customBlockOrder: nextCustomOrder
    });

    // Only relocate anchor if the previously anchored block is now skipped (e.g., header/footer toggled off)
    if (!nextOrdered.some((b) => b.blockId === nextActiveBlockId) && nextOrdered.length > 0) {
      nextActiveBlockId = nextOrdered[0].blockId;
      nextActiveWordIndex = 0;
      nextActiveCharOffset = 0;
    } else {
      const anchoredBlock = blocks.find((b) => b.blockId === nextActiveBlockId);
      if (anchoredBlock && anchoredBlock.words.length > 0) {
        const clampedIdx = Math.min(nextActiveWordIndex, anchoredBlock.words.length - 1);
        nextActiveWordIndex = clampedIdx;
        nextActiveCharOffset = anchoredBlock.words[clampedIdx].start;
      }
    }

    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE pdf_reading_state
         SET order_mode = ?,
             skip_header_footer = ?,
             custom_block_order_json = ?,
             active_block_id = ?,
             active_word_index = ?,
             active_char_offset = ?,
             updated_at = ?
         WHERE document_id = ?`
      )
      .run(
        nextOrderMode,
        nextSkip ? 1 : 0,
        JSON.stringify(nextCustomOrder),
        nextActiveBlockId,
        nextActiveWordIndex,
        nextActiveCharOffset,
        updatedAt,
        PDF_DOCUMENT_ID
      );

    return this.getPdfWorkbench();
  }

  public recordDictationEvent(input: {
    fixtureId: string;
    targetFieldId: string;
    action: string;
    outcome: string;
    insertedText: string;
  }): DictationAuditEvent {
    const eventId = `dict_${crypto.randomBytes(5).toString("hex")}`;
    const recordedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO dictation_events (
          event_id, fixture_id, target_field_id, action, outcome, inserted_text, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        eventId,
        input.fixtureId,
        input.targetFieldId,
        input.action,
        input.outcome,
        input.insertedText,
        recordedAt
      );

    return {
      eventId,
      fixtureId: input.fixtureId,
      targetFieldId: input.targetFieldId,
      action: input.action,
      outcome: input.outcome,
      insertedText: input.insertedText,
      recordedAt
    };
  }

  public listDictationEvents(limit = 20): DictationAuditEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM dictation_events ORDER BY rowid DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      eventId: String(r.event_id),
      fixtureId: String(r.fixture_id),
      targetFieldId: String(r.target_field_id),
      action: String(r.action),
      outcome: String(r.outcome),
      insertedText: String(r.inserted_text),
      recordedAt: String(r.recorded_at)
    }));
  }

  public close(): void {
    this.db.close();
  }
}
