import type {
  DictationFixture,
  PdfOrderMode,
  PdfWorkbenchPayload,
  StreamClientMode,
  StreamRunSummary,
  StreamScenario,
  StreamSentenceFixture,
  StreamTraceEntry
} from "../shared/types";

export interface StreamRunWithTrace extends StreamRunSummary {
  trace: StreamTraceEntry[];
}

export interface StreamFixtureResponse {
  endpoint: string;
  audioEngine: string;
  fullText: string;
  sentences: StreamSentenceFixture[];
  expectedSentenceOrder: string[];
  expectedFinalWord: string;
  totalExpectedWords: number;
  recentRuns: StreamRunWithTrace[];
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

export interface DictationFixturesResponse {
  fixtures: DictationFixture[];
  events: DictationAuditEvent[];
}

export async function fetchStreamFixture(): Promise<StreamFixtureResponse> {
  const res = await fetch("/api/stream/fixture");
  if (!res.ok) throw new Error(`Failed to load stream fixture (${res.status})`);
  return (await res.json()) as StreamFixtureResponse;
}

export async function saveStreamRun(payload: {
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
  trace: StreamTraceEntry[];
}): Promise<{ run: StreamRunWithTrace; recentRuns: StreamRunWithTrace[] }> {
  const res = await fetch("/api/stream/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Failed to save stream run (${res.status})`);
  return (await res.json()) as { run: StreamRunWithTrace; recentRuns: StreamRunWithTrace[] };
}

export async function fetchPdfWorkbench(): Promise<PdfWorkbenchPayload> {
  const res = await fetch("/api/pdf/workbench");
  if (!res.ok) throw new Error(`Failed to load PDF workbench (${res.status})`);
  return (await res.json()) as PdfWorkbenchPayload;
}

export async function updatePdfState(patch: {
  orderMode?: PdfOrderMode;
  skipHeaderFooter?: boolean;
  customBlockOrder?: string[];
  activeBlockId?: string;
  activeWordIndex?: number;
  activeCharOffset?: number;
}): Promise<PdfWorkbenchPayload> {
  const res = await fetch("/api/pdf/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch)
  });
  if (!res.ok) throw new Error(`Failed to update PDF state (${res.status})`);
  return (await res.json()) as PdfWorkbenchPayload;
}

export async function fetchDictationFixtures(): Promise<DictationFixturesResponse> {
  const res = await fetch("/api/dictation/fixtures");
  if (!res.ok) throw new Error(`Failed to load dictation fixtures (${res.status})`);
  return (await res.json()) as DictationFixturesResponse;
}

export async function resetWorkbenchDemo(): Promise<void> {
  const res = await fetch("/api/reset", { method: "POST" });
  if (!res.ok) throw new Error(`Failed to reset demo (${res.status})`);
}
