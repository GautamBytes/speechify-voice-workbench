import React, { useEffect, useRef, useState } from "react";
import type {
  SpeechChunkSsePayload,
  SpeechDoneSsePayload,
  SpeechMarkWord,
  StreamClientMode,
  StreamScenario,
  StreamTraceEntry
} from "../../shared/types";
import {
  fetchStreamFixture,
  saveStreamRun,
  type StreamFixtureResponse,
  type StreamRunWithTrace
} from "../api";

interface ParsedSseFrame {
  event: string;
  data: string;
}

async function consumeSseStream(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
  onEvent: (frame: ParsedSseFrame) => Promise<void>
): Promise<{ httpStatus: number; receivedDone: boolean }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok || !res.body) {
    throw new Error(`Stream request failed with HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let receivedDone = false;

  const flushBlock = async (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    if (eventName === "speech.done") {
      receivedDone = true;
    }
    await onEvent({ event: eventName, data: dataLines.join("\n") });
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx !== -1) {
      const rawBlock = buffer.slice(0, sepIdx).trim();
      buffer = buffer.slice(sepIdx + 2);
      if (rawBlock) {
        await flushBlock(rawBlock);
      }
      sepIdx = buffer.indexOf("\n\n");
    }
  }

  if (buffer.trim()) {
    await flushBlock(buffer.trim());
  }

  return { httpStatus: res.status, receivedDone };
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

const SCENARIO_META: Record<StreamScenario, { label: string; summary: string }> = {
  normal: {
    label: "Normal stream",
    summary: "Three sentences stream in order with synchronized word highlights."
  },
  mid_stream_disconnect: {
    label: "Mid-stream disconnect",
    summary:
      "Connection drops after sentence 2. Broken client repeats sentence 2; corrected client resumes once from the last played chunk."
  },
  marks_only_final_chunk: {
    label: "Marks-only final chunk",
    summary:
      'Final SSE event carries word mark "aligned." with empty audio. Broken client drops it; corrected client applies it.'
  }
};

function summarizeRunPlainLanguage(run: StreamRunWithTrace): string {
  const clientLabel = run.clientMode === "broken" ? "Broken client" : "Corrected client";
  const scenarioLabel = SCENARIO_META[run.scenario].label;
  if (run.passed) {
    return `${scenarioLabel} · ${clientLabel} passed — all ${run.expectedSentenceOrder.length} sentences played once (${run.observedSentenceOrder.join(" → ")}) and the final word "${run.observedFinalHighlightWord}" highlighted cleanly.`;
  }
  if (run.playbackFailures.some((f) => f.toLowerCase().includes("decode"))) {
    return `${scenarioLabel} · ${clientLabel} failed — browser audio decoding failed; 0 sentences completed playback and confirmed position stayed at ${run.confirmedChunkIndex}.`;
  }
  if (run.observedSentenceOrder.length > run.expectedSentenceOrder.length) {
    return `${scenarioLabel} · ${clientLabel} failed despite HTTP ${run.httpStatus} — reconnecting repeated a sentence (${run.observedSentenceOrder.join(" → ")}).`;
  }
  if (run.timestampFailures.length > 0 && run.playbackFailures.length === 0) {
    return `${scenarioLabel} · ${clientLabel} failed despite HTTP ${run.httpStatus} — audio played, but final word highlight "${run.expectedFinalWord}" was dropped.`;
  }
  return `${scenarioLabel} · ${clientLabel} failed despite HTTP ${run.httpStatus} — ${run.failures[0] ?? "playback or timestamp verification failed."}`;
}

interface ChunkPlaybackOutcome {
  ok: boolean;
  playedAudioMs: number;
  error?: string;
}

export const StreamingSandboxView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [fixture, setFixture] = useState<StreamFixtureResponse | null>(null);
  const [scenario, setScenario] = useState<StreamScenario>("mid_stream_disconnect");
  const [clientMode, setClientMode] = useState<StreamClientMode>("broken");
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1.0);
  const [running, setRunning] = useState(false);

  const [activeSentenceId, setActiveSentenceId] = useState<string | null>(null);
  const [activeWordKey, setActiveWordKey] = useState<string | null>(null);
  const [highlightedKeys, setHighlightedKeys] = useState<Set<string>>(new Set());
  const [missedKeys, setMissedKeys] = useState<Set<string>>(new Set());
  const [observedSentences, setObservedSentences] = useState<string[]>([]);
  const [confirmedBoundary, setConfirmedBoundary] = useState<number>(-1);
  const [trace, setTrace] = useState<StreamTraceEntry[]>([]);
  const [activeRun, setActiveRun] = useState<StreamRunWithTrace | null>(null);
  const [recentRuns, setRecentRuns] = useState<StreamRunWithTrace[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    let active = true;
    fetchStreamFixture()
      .then((data) => {
        if (!active) return;
        setFixture(data);
        setRecentRuns(data.recentRuns);
        setActiveRun(null);
        setHighlightedKeys(new Set());
        setMissedKeys(new Set());
        setObservedSentences([]);
        setConfirmedBoundary(-1);
        setTrace([]);
      })
      .catch((err: unknown) => {
        if (active) setErrorMsg(String(err));
      });
    return () => {
      active = false;
    };
  }, [resetEpoch]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      void audioCtxRef.current?.close();
    };
  }, []);

  const stopRun = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    setRunning(false);
    setActiveSentenceId(null);
    setActiveWordKey(null);
  };

  const clearCurrentRunDisplay = () => {
    setActiveRun(null);
    setActiveSentenceId(null);
    setActiveWordKey(null);
    setHighlightedKeys(new Set());
    setMissedKeys(new Set());
    setObservedSentences([]);
    setConfirmedBoundary(-1);
    setTrace([]);
    setErrorMsg(null);
  };

  const handleSelectScenario = (nextScenario: StreamScenario) => {
    if (nextScenario === scenario) return;
    setScenario(nextScenario);
    clearCurrentRunDisplay();
  };

  const handleSelectClientMode = (nextClient: StreamClientMode) => {
    if (nextClient === clientMode) return;
    setClientMode(nextClient);
    clearCurrentRunDisplay();
  };

  const currentRun =
    activeRun && activeRun.scenario === scenario && activeRun.clientMode === clientMode
      ? activeRun
      : null;
  const previousRun = !currentRun && recentRuns.length > 0 ? recentRuns[0] : null;

  /**
   * Decodes and plays real audio via Web Audio API.
   * Succeeds ONLY when `decodeAudioData` returns non-empty frames AND `AudioBufferSourceNode.onended`
   * fires in the audio engine.
   */
  const playChunkAudioAndHighlights = async (
    payload: SpeechChunkSsePayload,
    speed: number,
    signal: AbortSignal,
    onWordHighlight: (word: SpeechMarkWord) => void
  ): Promise<ChunkPlaybackOutcome> => {
    const words = payload.speech_marks?.chunks ?? [];
    if (!payload.audio_data) {
      return { ok: false, playedAudioMs: 0, error: "Empty audio_data payload." };
    }

    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) {
      return { ok: false, playedAudioMs: 0, error: "Web Audio API AudioContext is unavailable." };
    }

    let ctx = audioCtxRef.current;
    if (!ctx || ctx.state === "closed") {
      ctx = new AudioCtor();
      audioCtxRef.current = ctx;
    }
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch (err: unknown) {
        return {
          ok: false,
          playedAudioMs: 0,
          error: `AudioContext resume failed: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }

    let audioBuf: AudioBuffer;
    try {
      const arrayBuf = base64ToArrayBuffer(payload.audio_data);
      audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
    } catch (err: unknown) {
      return {
        ok: false,
        playedAudioMs: 0,
        error: `Audio decode failed for ${payload._harnessSentenceId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      };
    }

    if (!audioBuf || audioBuf.length === 0 || audioBuf.duration <= 0) {
      return {
        ok: false,
        playedAudioMs: 0,
        error: `Decoded audio buffer for ${payload._harnessSentenceId} contains zero frames.`
      };
    }

    const expectedDurationMs = Math.max(80, Math.round((audioBuf.duration * 1000) / speed));
    const baseStart = words.length > 0 ? words[0].start_time : 0;
    const baseEnd = words.length > 0 ? words[words.length - 1].end_time : expectedDurationMs;
    const markDuration = Math.max(1, baseEnd - baseStart);

    const source = ctx.createBufferSource();
    source.buffer = audioBuf;
    source.playbackRate.value = speed;
    source.connect(ctx.destination);

    const timers: number[] = [];
    const startedAt = performance.now();

    return await new Promise<ChunkPlaybackOutcome>((resolve) => {
      let settled = false;

      const cleanup = () => {
        for (const t of timers) window.clearTimeout(t);
        window.clearTimeout(stallWatchdog);
        signal.removeEventListener("abort", onAbort);
        source.onended = null;
      };

      const finish = (outcome: ChunkPlaybackOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onAbort = () => {
        try {
          source.stop();
        } catch {
          // ignore
        }
        finish({ ok: false, playedAudioMs: 0, error: "Playback aborted by user." });
      };

      const stallWatchdog = window.setTimeout(() => {
        try {
          source.stop();
        } catch {
          // ignore
        }
        finish({
          ok: false,
          playedAudioMs: 0,
          error: `Audio engine stalled while playing ${payload._harnessSentenceId} (onended did not fire within ${expectedDurationMs + 3500}ms).`
        });
      }, expectedDurationMs + 3500);

      signal.addEventListener("abort", onAbort, { once: true });

      source.onended = () => {
        if (signal.aborted) {
          finish({ ok: false, playedAudioMs: 0, error: "Playback aborted by user." });
          return;
        }
        for (const w of words) {
          onWordHighlight(w);
        }
        finish({
          ok: true,
          playedAudioMs: Math.max(1, Math.round(performance.now() - startedAt))
        });
      };

      for (const w of words) {
        const relRatio = Math.max(0, (w.start_time - baseStart) / markDuration);
        const delayMs = Math.round(relRatio * expectedDurationMs);
        const t = window.setTimeout(() => {
          if (!signal.aborted && !settled) {
            onWordHighlight(w);
          }
        }, delayMs);
        timers.push(t);
      }

      try {
        source.start(0);
      } catch (err: unknown) {
        finish({
          ok: false,
          playedAudioMs: 0,
          error: `AudioBufferSourceNode.start failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        });
      }
    });
  };

  const runStreamTest = async () => {
    if (!fixture || running) return;
    stopRun();

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setErrorMsg(null);
    setHighlightedKeys(new Set());
    setMissedKeys(new Set());
    setObservedSentences([]);
    setConfirmedBoundary(-1);
    setTrace([]);
    setActiveRun(null);

    const startWall = performance.now();
    let seq = 0;
    const localTrace: StreamTraceEntry[] = [];
    const localObservedSentences: string[] = [];
    const localHighlightedSet = new Set<string>();
    const playbackFailures: string[] = [];
    const timestampFailures: string[] = [];
    let lastHighlightedWord: string | null = null;
    let confirmedChunkIndex = -1;
    let httpStatus = 200;

    const pushTrace = (
      kind: StreamTraceEntry["kind"],
      sentenceId: string | null,
      detail: string
    ) => {
      seq += 1;
      const entry: StreamTraceEntry = {
        seq,
        kind,
        timestampMs: Math.round(performance.now() - startWall),
        sentenceId,
        detail
      };
      localTrace.push(entry);
      setTrace([...localTrace]);
    };

    const wordKey = (w: SpeechMarkWord) => `${w.start}:${w.end}:${w.value}`;

    const handleFrame = async (frame: ParsedSseFrame) => {
      if (controller.signal.aborted) return;

      if (frame.event === "speech.done") {
        const doneData = JSON.parse(frame.data) as SpeechDoneSsePayload;
        pushTrace(
          "SERVER_DONE",
          null,
          `Received speech.done (${doneData.billable_characters_count} billable chars, ${doneData.audio_format}).`
        );
        return;
      }

      if (frame.event !== "speech.chunk") return;
      const chunk = JSON.parse(frame.data) as SpeechChunkSsePayload;
      const isMarksOnly = !chunk.audio_data || chunk._harnessMarksOnly;

      if (isMarksOnly) {
        pushTrace(
          "SERVER_MARKS_ONLY_CHUNK",
          chunk._harnessSentenceId,
          `Chunk #${chunk._harnessChunkIndex}: audio_data="" (marks-only trailing chunk with ${chunk.speech_marks?.chunks.length ?? 0} word mark).`
        );

        if (clientMode === "broken") {
          const dropped = chunk.speech_marks?.chunks.map((w) => `"${w.value}"`).join(", ") ?? "";
          pushTrace(
            "HIGHLIGHT_DROPPED",
            chunk._harnessSentenceId,
            `Broken client ignored empty audio_data chunk — dropped final word mark ${dropped}.`
          );
          return;
        }

        const words = chunk.speech_marks?.chunks ?? [];
        for (const w of words) {
          const k = wordKey(w);
          localHighlightedSet.add(k);
          lastHighlightedWord = w.value;
          setActiveWordKey(k);
          setHighlightedKeys(new Set(localHighlightedSet));
          pushTrace(
            "HIGHLIGHT_APPLIED",
            chunk._harnessSentenceId,
            `Corrected client applied marks-only final highlight "${w.value}" (${w.start_time}–${w.end_time}ms).`
          );
        }
        return;
      }

      pushTrace(
        "SERVER_CHUNK",
        chunk._harnessSentenceId,
        `Chunk #${chunk._harnessChunkIndex}: ${Math.round((chunk.audio_data.length * 3) / 4 / 1024)} KB WAV + ${chunk.speech_marks?.chunks.length ?? 0} word marks.`
      );

      setActiveSentenceId(chunk._harnessSentenceId);

      const outcome = await playChunkAudioAndHighlights(
        chunk,
        playbackSpeed,
        controller.signal,
        (w) => {
          const k = wordKey(w);
          localHighlightedSet.add(k);
          lastHighlightedWord = w.value;
          setActiveWordKey(k);
          setHighlightedKeys(new Set(localHighlightedSet));
        }
      );

      if (controller.signal.aborted) return;

      if (!outcome.ok) {
        const errDetail = outcome.error || `Audio playback failed for ${chunk._harnessSentenceId}.`;
        playbackFailures.push(errDetail);
        pushTrace("BROWSER_AUDIO_FAILED", chunk._harnessSentenceId, errDetail);
        return;
      }

      localObservedSentences.push(chunk._harnessSentenceId);
      setObservedSentences([...localObservedSentences]);
      confirmedChunkIndex = Math.max(confirmedChunkIndex, chunk._harnessChunkIndex);
      setConfirmedBoundary(confirmedChunkIndex);

      pushTrace(
        "BROWSER_AUDIO_PLAYED",
        chunk._harnessSentenceId,
        `Audio engine completed ${chunk._harnessSentenceId} (${outcome.playedAudioMs}ms at ${playbackSpeed}x; confirmed chunk #${confirmedChunkIndex}).`
      );
      const lastWordInChunk = chunk.speech_marks?.chunks[chunk.speech_marks.chunks.length - 1];
      if (lastWordInChunk) {
        pushTrace(
          "HIGHLIGHT_APPLIED",
          chunk._harnessSentenceId,
          `Applied ${chunk.speech_marks?.chunks.length ?? 0} word highlights through "${lastWordInChunk.value}".`
        );
      }
    };

    try {
      const attempt1 = await consumeSseStream(
        fixture.endpoint,
        {
          scenario,
          input: fixture.fullText,
          voice_id: "simba-local-samantha",
          audio_format: "wav"
        },
        { "X-Harness-Attempt": "1" },
        controller.signal,
        handleFrame
      );
      httpStatus = attempt1.httpStatus;

      if (!attempt1.receivedDone && !controller.signal.aborted) {
        pushTrace(
          "HARNESS_DISCONNECT",
          null,
          `[Local Test Harness] Stream closed early with confirmed playback boundary at chunk #${confirmedChunkIndex} (no speech.done).`
        );

        if (clientMode === "broken") {
          const naiveResumeAfter = Math.max(-1, confirmedChunkIndex - 1);
          pushTrace(
            "CLIENT_RECONNECT",
            null,
            `[Local Test Harness] Broken client reconnected with X-Harness-Resume-After-Chunk: ${naiveResumeAfter} (re-requests already-played s2).`
          );
          await consumeSseStream(
            fixture.endpoint,
            {
              scenario,
              input: fixture.fullText,
              voice_id: "simba-local-samantha",
              audio_format: "wav"
            },
            {
              "X-Harness-Attempt": "2",
              "X-Harness-Resume-After-Chunk": String(naiveResumeAfter)
            },
            controller.signal,
            handleFrame
          );
        } else {
          pushTrace(
            "CLIENT_RECONNECT",
            null,
            `[Local Test Harness] Corrected client reconnected from confirmed playback boundary X-Harness-Resume-After-Chunk: ${confirmedChunkIndex}.`
          );
          await consumeSseStream(
            fixture.endpoint,
            {
              scenario,
              input: fixture.fullText,
              voice_id: "simba-local-samantha",
              audio_format: "wav"
            },
            {
              "X-Harness-Attempt": "2",
              "X-Harness-Resume-After-Chunk": String(confirmedChunkIndex)
            },
            controller.signal,
            handleFrame
          );
        }
      }

      if (controller.signal.aborted) return;

      const expectedSeq = fixture.expectedSentenceOrder.join(" -> ");
      const observedSeq = localObservedSentences.join(" -> ");
      if (observedSeq !== expectedSeq) {
        playbackFailures.push(
          `Playback sequence diverged: expected [${expectedSeq}] but audio engine completed [${observedSeq || "(none)"}].`
        );
      }

      const allExpectedWords = fixture.sentences.flatMap((s) => s.words);
      const missed = new Set<string>();
      for (const w of allExpectedWords) {
        const k = wordKey(w);
        if (!localHighlightedSet.has(k)) {
          missed.add(k);
        }
      }
      setMissedKeys(missed);

      if (lastHighlightedWord !== fixture.expectedFinalWord) {
        timestampFailures.push(
          `Final highlight mismatch: expected "${fixture.expectedFinalWord}" but observed "${lastHighlightedWord ?? "(none)"}".`
        );
      }
      if (missed.size > 0) {
        timestampFailures.push(`Missed ${missed.size} expected word highlight(s).`);
      }

      const failures = [...playbackFailures, ...timestampFailures];
      const passed = playbackFailures.length === 0 && timestampFailures.length === 0;

      const saved = await saveStreamRun({
        scenario,
        clientMode,
        httpStatus,
        expectedSentenceOrder: fixture.expectedSentenceOrder,
        observedSentenceOrder: localObservedSentences,
        expectedFinalWord: fixture.expectedFinalWord,
        observedFinalHighlightWord: lastHighlightedWord,
        totalExpectedWords: fixture.totalExpectedWords,
        totalHighlightedWords: localHighlightedSet.size,
        confirmedChunkIndex,
        passed,
        playbackFailures,
        timestampFailures,
        failures,
        trace: localTrace
      });

      setActiveRun(saved.run);
      setRecentRuns(saved.recentRuns);
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setErrorMsg(String(err));
      }
    } finally {
      setRunning(false);
      setActiveSentenceId(null);
      setActiveWordKey(null);
    }
  };

  return (
    <section aria-label="Streaming API Sandbox">
      {/* Compact Primary Control Bar */}
      <div className="toolbar-bar" data-testid="stream-toolbar">
        <div className="toolbar-group">
          <div className="segmented" role="group" aria-label="Stream scenario">
            {(Object.keys(SCENARIO_META) as StreamScenario[]).map((sc) => (
              <button
                key={sc}
                type="button"
                data-testid={`scenario-${sc}`}
                className={`segment-btn ${scenario === sc ? "active" : ""}`}
                disabled={running}
                onClick={() => handleSelectScenario(sc)}
              >
                {SCENARIO_META[sc].label}
              </button>
            ))}
          </div>

          <span className="toolbar-divider" aria-hidden="true" />

          <div className="segmented" role="group" aria-label="Client implementation">
            <button
              type="button"
              data-testid="client-broken"
              className={`segment-btn ${clientMode === "broken" ? "active-danger" : ""}`}
              disabled={running}
              onClick={() => handleSelectClientMode("broken")}
            >
              Broken client
            </button>
            <button
              type="button"
              data-testid="client-corrected"
              className={`segment-btn ${clientMode === "corrected" ? "active-success" : ""}`}
              disabled={running}
              onClick={() => handleSelectClientMode("corrected")}
            >
              Corrected client
            </button>
          </div>
        </div>

        <div className="toolbar-group">
          <div className="segmented" role="group" aria-label="Playback speed">
            <button
              type="button"
              data-testid="speed-1x"
              className={`segment-btn ${playbackSpeed === 1.0 ? "active" : ""}`}
              disabled={running}
              onClick={() => setPlaybackSpeed(1.0)}
            >
              1x
            </button>
            <button
              type="button"
              data-testid="speed-4x"
              className={`segment-btn ${playbackSpeed === 4.0 ? "active" : ""}`}
              disabled={running}
              onClick={() => setPlaybackSpeed(4.0)}
            >
              4x
            </button>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            data-testid="run-stream-test"
            disabled={running || !fixture}
            onClick={() => void runStreamTest()}
          >
            {running ? "Playing stream..." : "Run & play"}
          </button>
          {running && (
            <button type="button" className="btn" onClick={stopRun}>
              Stop
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="verdict-card fail" role="alert">
          <strong>Stream error:</strong> {errorMsg}
        </div>
      )}

      {/* Immediate Pass/Fail Outcome Strictly Tied to the Active Scenario & Client */}
      <div
        className={`verdict-card ${currentRun ? (currentRun.passed ? "pass" : "fail") : "idle"}`}
        data-testid="stream-verdict-banner"
        data-verdict-state={currentRun ? (currentRun.passed ? "pass" : "fail") : "not-run"}
        role="status"
      >
        <div style={{ flex: 1, minWidth: 240 }}>
          <div className="verdict-headline">
            {currentRun
              ? summarizeRunPlainLanguage(currentRun)
              : `${SCENARIO_META[scenario].label} · ${
                  clientMode === "broken" ? "Broken client" : "Corrected client"
                } — Not yet run. Press Run & play to verify this selection.`}
          </div>
          {currentRun ? (
            <div className="verdict-checks">
              <span data-testid="playback-check-detail">
                <strong>Audio playback:</strong>{" "}
                {currentRun.playbackFailures.length === 0
                  ? `PASS (${currentRun.observedSentenceOrder.join(" → ")})`
                  : `FAIL — ${currentRun.playbackFailures.join(" ")}`}
              </span>
              <span data-testid="timestamp-check-detail">
                <strong>Word timestamps:</strong>{" "}
                {currentRun.timestampFailures.length === 0
                  ? `PASS (${currentRun.totalHighlightedWords}/${currentRun.totalExpectedWords} · "${currentRun.observedFinalHighlightWord}")`
                  : `FAIL — ${currentRun.timestampFailures.join(" ")}`}
              </span>
            </div>
          ) : (
            <div className="verdict-checks">
              <span>{SCENARIO_META[scenario].summary}</span>
              {previousRun && (
                <span data-testid="previous-run-note">
                  <strong>Previous run:</strong> {SCENARIO_META[previousRun.scenario].label} ·{" "}
                  {previousRun.clientMode === "broken" ? "Broken client" : "Corrected client"} (
                  {previousRun.passed ? "PASS" : "FAIL"})
                </span>
              )}
            </div>
          )}
        </div>
        {currentRun ? (
          <span className={`pill ${currentRun.passed ? "pill-success" : "pill-danger"}`}>
            {currentRun.passed ? "VERIFIED PASS" : "FAIL"}
          </span>
        ) : (
          <span className="pill pill-neutral" data-testid="verdict-status-badge">
            Not yet run
          </span>
        )}
      </div>

      {/* Main Spoken Transcript Player (Above the Fold at 1440 x 900) */}
      <div className="transcript-stage" data-testid="stream-reader-stage">
        <div className="transcript-header">
          <div>
            <h2 className="card-title">Spoken transcript &amp; word highlights</h2>
            <p className="card-desc">
              Active words highlight as the browser audio engine plays each streamed chunk.
            </p>
          </div>
          <span className="pill pill-accent tabular">
            {highlightedKeys.size} / {fixture?.totalExpectedWords ?? 0} words highlighted
          </span>
        </div>

        <div>
          {fixture?.sentences.map((s) => (
            <div
              key={s.sentenceId}
              className={`sentence-row ${activeSentenceId === s.sentenceId ? "playing" : ""}`}
            >
              <span className="sentence-tag">{s.sentenceId}</span>
              <div className="sentence-words">
                {s.words.map((w) => {
                  const key = `${w.start}:${w.end}:${w.value}`;
                  const isActive = activeWordKey === key;
                  const isMissed = missedKeys.has(key);
                  const isHighlighted = highlightedKeys.has(key);
                  return (
                    <span
                      key={key}
                      data-word={w.value}
                      className={`word-token ${
                        isActive
                          ? "active-word"
                          : isMissed
                            ? "missed-word"
                            : isHighlighted
                              ? "highlighted"
                              : ""
                      }`}
                    >
                      {w.value}
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="compact-metrics">
          <div className="metric-chip">
            <div className="metric-label">Expected sequence</div>
            <div className="metric-value mono">
              {fixture?.expectedSentenceOrder.join(" → ") ?? "s1 → s2 → s3"}
            </div>
          </div>
          <div className="metric-chip">
            <div className="metric-label">Audio played</div>
            <div className="metric-value mono" data-testid="observed-sentence-order">
              {observedSentences.length > 0 ? observedSentences.join(" → ") : "—"}
            </div>
          </div>
          <div className="metric-chip">
            <div className="metric-label">Confirmed chunk</div>
            <div className="metric-value mono" data-testid="confirmed-chunk-index">
              {confirmedBoundary}
            </div>
          </div>
          <div className="metric-chip">
            <div className="metric-label">Final word highlight</div>
            <div className="metric-value mono" data-testid="observed-final-word">
              {currentRun?.observedFinalHighlightWord ?? "—"}
            </div>
          </div>
        </div>
      </div>

      {/* Collapsible Technical Details (SSE Trace, Endpoint Contract, Run History) */}
      <details className="tech-drawer" data-testid="stream-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            {trace.length} trace events · {recentRuns.length} saved runs
          </span>
        </summary>
        <div className="tech-drawer-body">
          <p className="card-desc" style={{ margin: 0 }}>
            Local mock of <code className="mono">POST /v1/audio/stream/with-timestamps</code>{" "}
            streaming offline WAV fixtures over SSE. Disconnect injection and resume headers (
            <code className="mono">X-Harness-Resume-After-Chunk</code>) belong strictly to this
            local test harness.
          </p>

          <div>
            <h3 className="card-title" style={{ marginBottom: 8 }}>
              SSE, playback &amp; highlight trace
            </h3>
            <div className="table-scroll" aria-label="Unified stream trace">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Time</th>
                    <th>Event</th>
                    <th>Sentence</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {trace.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ color: "var(--ink-muted)" }}>
                        Run a stream test above to record SSE chunks, playback completion, and
                        applied highlights.
                      </td>
                    </tr>
                  ) : (
                    trace.map((entry) => (
                      <tr key={entry.seq}>
                        <td className="mono">{entry.seq}</td>
                        <td className="mono">{entry.timestampMs}ms</td>
                        <td>
                          <span
                            className={`pill ${
                              entry.kind === "HIGHLIGHT_DROPPED" ||
                              entry.kind === "BROWSER_AUDIO_FAILED"
                                ? "pill-danger"
                                : entry.kind === "HARNESS_DISCONNECT" ||
                                    entry.kind === "CLIENT_RECONNECT"
                                  ? "pill-accent"
                                  : entry.kind === "HIGHLIGHT_APPLIED" ||
                                      entry.kind === "BROWSER_AUDIO_PLAYED"
                                    ? "pill-success"
                                    : "pill-neutral"
                            }`}
                          >
                            {entry.kind}
                          </span>
                        </td>
                        <td className="mono">{entry.sentenceId ?? "—"}</td>
                        <td>{entry.detail}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <h3 className="card-title" style={{ marginBottom: 8 }}>
              Saved run history (SQLite)
            </h3>
            <div className="table-scroll" aria-label="Persisted stream runs">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Run ID</th>
                    <th>Scenario</th>
                    <th>Client</th>
                    <th>Audio played</th>
                    <th>Confirmed chunk</th>
                    <th>Final highlight</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRuns.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ color: "var(--ink-muted)" }}>
                        No runs saved yet.
                      </td>
                    </tr>
                  ) : (
                    recentRuns.map((r) => (
                      <tr key={r.runId}>
                        <td className="mono">{r.runId}</td>
                        <td className="mono">{r.scenario}</td>
                        <td>{r.clientMode}</td>
                        <td className="mono">
                          {r.observedSentenceOrder.length > 0
                            ? r.observedSentenceOrder.join(" → ")
                            : "(none)"}
                        </td>
                        <td className="mono">{r.confirmedChunkIndex}</td>
                        <td className="mono">{r.observedFinalHighlightWord ?? "(none)"}</td>
                        <td>
                          <span className={`pill ${r.passed ? "pill-success" : "pill-danger"}`}>
                            {r.passed ? "PASS" : "FAIL"}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </details>
    </section>
  );
};
