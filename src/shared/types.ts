// =============================================================================
// Shared Types — Speechify Voice Workbench (Independent Local Prototype)
// =============================================================================

export type StreamScenario = "normal" | "mid_stream_disconnect" | "marks_only_final_chunk";

export type StreamClientMode = "broken" | "corrected";

export interface SpeechMarkWord {
  type: "word";
  start: number;
  end: number;
  start_time: number;
  end_time: number;
  value: string;
}

export interface SpeechMarkSentence {
  type: "sentence";
  start: number;
  end: number;
  start_time: number;
  end_time: number;
  value: string;
  chunks: SpeechMarkWord[];
}

/**
 * Matches Speechify's `POST /v1/audio/stream/with-timestamps` `speech.chunk` SSE event shape.
 * Fields prefixed with `_harness` belong strictly to the local test harness.
 */
export interface SpeechChunkSsePayload {
  audio_data: string;
  speech_marks: SpeechMarkSentence | null;
  _harnessChunkIndex: number;
  _harnessSentenceId: string;
  _harnessMarksOnly?: boolean;
}

export interface SpeechDoneSsePayload {
  billable_characters_count: number;
  audio_format: "wav";
  model: "simba-3.5";
  _harnessScenario: StreamScenario;
}

export interface StreamSentenceFixture {
  sentenceId: string;
  text: string;
  audioFilename: string;
  durationMs: number;
  startChar: number;
  endChar: number;
  startTimeMs: number;
  endTimeMs: number;
  words: SpeechMarkWord[];
}

export interface StreamTraceEntry {
  seq: number;
  kind:
    | "SERVER_CHUNK"
    | "SERVER_MARKS_ONLY_CHUNK"
    | "HARNESS_DISCONNECT"
    | "CLIENT_RECONNECT"
    | "SERVER_DONE"
    | "BROWSER_AUDIO_PLAYED"
    | "BROWSER_AUDIO_FAILED"
    | "HIGHLIGHT_APPLIED"
    | "HIGHLIGHT_DROPPED";
  timestampMs: number;
  sentenceId: string | null;
  detail: string;
}

export interface StreamRunSummary {
  runId: string;
  scenario: StreamScenario;
  clientMode: StreamClientMode;
  httpStatus: number;
  expectedSentenceOrder: string[];
  observedSentenceOrder: string[];
  expectedFinalWord: string;
  observedFinalHighlightWord: string | null;
  totalExpectedWords: number;
  totalHighlightedWords: number;
  confirmedChunkIndex: number;
  passed: boolean;
  playbackFailures: string[];
  timestampFailures: string[];
  failures: string[];
  recordedAt: string;
}

// =============================================================================
// Demo 2: Reading Order Repair (Two-Column PDF Accessibility)
// =============================================================================

export type PdfOrderMode = "row" | "column" | "custom";

export type PdfBlockKind = "header" | "body" | "footer";

export interface PdfBlockBox {
  /** Normalized 0..100 coordinates over the synthetic PDF page */
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

export interface PdfReadingBlock {
  blockId: string;
  column: 0 | 1 | 2; // 0 = full-width header/footer, 1 = left col, 2 = right col
  rowIndex: number;
  kind: PdfBlockKind;
  label: string;
  text: string;
  hasProtectedInlineData?: string;
  audioFilename: string;
  durationMs: number;
  box: PdfBlockBox;
  words: SpeechMarkWord[];
}

export interface PdfReadingSavedState {
  documentId: string;
  orderMode: PdfOrderMode;
  skipHeaderFooter: boolean;
  customBlockOrder: string[];
  /** Stable source anchor: changing order NEVER moves the listener to unrelated text */
  activeBlockId: string;
  activeWordIndex: number;
  activeCharOffset: number;
  updatedAt: string;
}

export interface PdfWorkbenchPayload {
  documentId: string;
  title: string;
  pdfFilename: string;
  pdfUrl: string;
  blocks: PdfReadingBlock[];
  savedState: PdfReadingSavedState;
  orderedBlocks: PdfReadingBlock[];
}

// =============================================================================
// Demo 3: Dictation Review (Unpacked Chrome MV3 Extension)
// =============================================================================

export type DictationFixtureId =
  | "fast_path_cleanup"
  | "material_amount_error"
  | "material_negation_flip"
  | "material_date_change"
  | "spoken_self_correction";

export interface DictationFixture {
  id: DictationFixtureId;
  label: string;
  rawTranscript: string;
  polishedRewrite: string;
  safeOriginalCleaned: string;
  readbackAudioFile: string;
  readbackText: string;
}

export type MaterialChangeKind =
  | "AMOUNT_CHANGED"
  | "NEGATION_FLIPPED"
  | "DATE_CHANGED"
  | "QUANTITY_CHANGED"
  | "MEANING_CHANGED"
  | "SPOKEN_SELF_CORRECTION";

export interface MaterialChangeItem {
  kind: MaterialChangeKind;
  rawFragment: string;
  rewriteFragment: string;
  explanation: string;
}

export interface DictationReviewDecision {
  action: "AUTO_INSERT" | "HOLD_FOR_REVIEW" | "CONFIRM_SELF_CORRECTION";
  summary: string;
  changes: MaterialChangeItem[];
  recommendedText: string;
}
