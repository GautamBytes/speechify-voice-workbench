import "./streaming.css";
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

const scenarios: Record<StreamScenario, string> = {
  normal: "Normal stream",
  mid_stream_disconnect: "Mid-stream disconnect",
  marks_only_final_chunk: "Marks-only final chunk"
};
const clients = { broken: "Broken client", corrected: "Corrected client" };

interface PlaybackSample {
  run: StreamRunWithTrace;
  firstAudioMs: number | null;
}

function peaks(buffer: AudioBuffer) {
  const samples = buffer.getChannelData(0);
  const count = 116;
  return Array.from({ length: count }, (_, index) => {
    let peak = 0;
    for (
      let i = Math.floor((index * samples.length) / count);
      i < Math.floor(((index + 1) * samples.length) / count);
      i++
    ) {
      peak = Math.max(peak, Math.abs(samples[i]));
    }
    const height = Math.round(4 + 54 * Math.sqrt(peak));
    return `M${index * 4 + 2} ${32 - height / 2}v${height}`;
  }).join("");
}

function summarizeRun(run: StreamRunWithTrace) {
  if (run.passed) return "All sentences played once. Every word highlighted.";
  if (run.playbackFailures.some((f) => f.toLowerCase().includes("decode"))) return "Audio decoding failed.";
  if (new Set(run.observedSentenceOrder).size < run.observedSentenceOrder.length)
    return "Reconnecting repeated a sentence.";
  if (run.timestampFailures.length && !run.playbackFailures.length)
    return "Playback finished, but the client dropped highlights.";
  return "Playback did not match the source.";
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
  const [delayMs, setDelayMs] = useState(0);
  const [dropAfter, setDropAfter] = useState(2);
  const [firstAudioMs, setFirstAudioMs] = useState<number | null>(null);
  const [comparison, setComparison] = useState<Partial<Record<StreamClientMode, PlaybackSample>>>({});
  const [wave, setWave] = useState("");
  const waveRef = useRef<HTMLDivElement>(null);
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
    stopRun();
    clearCurrentRunDisplay();
    setComparison({});
    setRecentRuns([]);
    fetchStreamFixture()
      .then((data) => {
        if (!active) return;
        setFixture(data);
        const first = data.sentences[0];
        if (first && window.OfflineAudioContext) {
          const decoder = new OfflineAudioContext(1, 1, 16000);
          fetch("/api/audio/" + encodeURIComponent(first.audioFilename))
            .then((r) => r.arrayBuffer())
            .then((bytes) => decoder.decodeAudioData(bytes))
            .then((buffer) => {
              if (active && !abortRef.current) setWave(peaks(buffer));
            })
            .catch(() => {
              /* The playback path reports decoding errors. */
            });
        }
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
    setFirstAudioMs(null);
    waveRef.current?.style.setProperty("--progress", "0%");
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
    setComparison({});
    setScenario(nextScenario);
    clearCurrentRunDisplay();
  };

  const handleSelectClientMode = (nextClient: StreamClientMode) => {
    if (nextClient === clientMode) return;
    setClientMode(nextClient);
    clearCurrentRunDisplay();
  };

  const currentRun =
    activeRun && activeRun.scenario === scenario && activeRun.clientMode === clientMode ? activeRun : null;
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
    onStart: () => void,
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
    if (signal.aborted) return { ok: false, playedAudioMs: 0 };
    const baseStart = payload.speech_marks?.start_time ?? 0;
    setWave(peaks(audioBuf));
    const source = ctx.createBufferSource();
    source.buffer = audioBuf;
    source.playbackRate.value = speed;
    source.connect(ctx.destination);

    const timers: number[] = [];
    const startedAt = performance.now();

    return await new Promise<ChunkPlaybackOutcome>((resolve) => {
      let settled = false;
      let animation = 0;
      const startTime = ctx.currentTime;
      const tick = () => {
        const progress = Math.min(1, ((ctx.currentTime - startTime) * speed) / audioBuf.duration);
        waveRef.current?.style.setProperty("--progress", progress * 100 + "%");
        if (progress < 1) animation = requestAnimationFrame(tick);
      };

      const cleanup = () => {
        cancelAnimationFrame(animation);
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
        waveRef.current?.style.setProperty("--progress", "100%");
        finish({
          ok: true,
          playedAudioMs: Math.max(1, Math.round(performance.now() - startedAt))
        });
      };

      for (const w of words) {
        const offset = (w.start_time - baseStart) / speed;
        const deadline = (w.end_time - baseStart) / speed;
        const t = window.setTimeout(
          () => {
            // Allow a small rendering delay at 4×. Never backfill when playback ends.
            const elapsed = (ctx.currentTime - startTime) * 1000;
            if (
              !signal.aborted &&
              !settled &&
              elapsed < Math.min(expectedDurationMs, deadline + (speed > 1 ? 45 : 12))
            ) {
              onWordHighlight(w);
            }
          },
          Math.max(0, offset)
        );
        timers.push(t);
      }

      try {
        source.start(startTime);
        onStart();
        tick();
      } catch (err: unknown) {
        finish({
          ok: false,
          playedAudioMs: 0,
          error: `AudioBufferSourceNode.start failed: ${err instanceof Error ? err.message : String(err)}`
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
    waveRef.current?.style.setProperty("--progress", "0%");
    setFirstAudioMs(null);
    let firstStart: number | null = null;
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

    const pushTrace = (kind: StreamTraceEntry["kind"], sentenceId: string | null, detail: string) => {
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

    let pendingTail: SpeechChunkSsePayload | null = null;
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
      let chunk = JSON.parse(frame.data) as SpeechChunkSsePayload;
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

        if (!pendingTail?.speech_marks || pendingTail._harnessSentenceId !== chunk._harnessSentenceId) {
          timestampFailures.push("Timestamp update arrived without a matching audio chunk.");
          return;
        }
        // Bind late marks to the same audio clock before the final sentence starts.
        pendingTail.speech_marks.chunks.push(...(chunk.speech_marks?.chunks ?? []));
        chunk = pendingTail;
        pendingTail = null;
      } else {
        pushTrace(
          "SERVER_CHUNK",
          chunk._harnessSentenceId,
          `Chunk #${chunk._harnessChunkIndex}: ${Math.round((chunk.audio_data.length * 3) / 4 / 1024)} KB WAV + ${chunk.speech_marks?.chunks.length ?? 0} word marks.`
        );
        const sentence = fixture.sentences[chunk._harnessChunkIndex];
        if (
          clientMode === "corrected" &&
          sentence &&
          chunk.speech_marks &&
          chunk.speech_marks.chunks.length < sentence.words.length
        ) {
          pendingTail = chunk;
          return;
        }
      }

      setActiveSentenceId(chunk._harnessSentenceId);
      setActiveWordKey(null);
      const applied: SpeechMarkWord[] = [];
      const outcome = await playChunkAudioAndHighlights(
        chunk,
        playbackSpeed,
        controller.signal,
        () => {
          if (firstStart === null) {
            firstStart = Math.round(performance.now() - startWall);
            setFirstAudioMs(firstStart);
          }
        },
        (w) => {
          applied.push(w);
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

      setActiveWordKey(null);
      setActiveSentenceId(null);
      localObservedSentences.push(chunk._harnessSentenceId);
      setObservedSentences([...localObservedSentences]);
      confirmedChunkIndex = Math.max(confirmedChunkIndex, chunk._harnessChunkIndex);
      setConfirmedBoundary(confirmedChunkIndex);

      pushTrace(
        "BROWSER_AUDIO_PLAYED",
        chunk._harnessSentenceId,
        `Audio engine completed ${chunk._harnessSentenceId} (${outcome.playedAudioMs}ms at ${playbackSpeed}x; confirmed chunk #${confirmedChunkIndex}).`
      );
      const skipped = (chunk.speech_marks?.chunks.length ?? 0) - applied.length;
      if (skipped) {
        const detail = skipped + " word highlights missed during " + chunk._harnessSentenceId;
        timestampFailures.push(detail);
        pushTrace("HIGHLIGHT_DROPPED", chunk._harnessSentenceId, detail);
      }
      if (applied.length)
        pushTrace(
          "HIGHLIGHT_APPLIED",
          chunk._harnessSentenceId,
          `Applied ${applied.length} highlights through "${applied.at(-1)?.value}".`
        );
    };

    try {
      const request = {
        scenario,
        input: fixture.fullText,
        voice_id: "simba-local-samantha",
        audio_format: "wav",
        _harnessDelayMs: delayMs,
        _harnessDropAfter: dropAfter
      };
      const attempt1 = await consumeSseStream(
        fixture.endpoint,
        request,
        { "X-Harness-Attempt": "1" },
        controller.signal,
        handleFrame
      );
      httpStatus = attempt1.httpStatus;
      if (!attempt1.receivedDone && !controller.signal.aborted) {
        pushTrace(
          "HARNESS_DISCONNECT",
          null,
          `[Local Test Harness] No speech.done after chunk #${confirmedChunkIndex}.`
        );
        const resumeAfter =
          clientMode === "broken" ? Math.max(-1, confirmedChunkIndex - 1) : confirmedChunkIndex;
        pushTrace(
          "CLIENT_RECONNECT",
          null,
          `[Local Test Harness] ${clients[clientMode]} sent X-Harness-Resume-After-Chunk: ${resumeAfter}.`
        );
        const retry = await consumeSseStream(
          fixture.endpoint,
          request,
          {
            "X-Harness-Attempt": "2",
            "X-Harness-Resume-After-Chunk": String(resumeAfter)
          },
          controller.signal,
          handleFrame
        );
        if (!retry.receivedDone) playbackFailures.push("Retry ended without speech.done.");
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

      if (controller.signal.aborted) return;
      setComparison((old) => ({ ...old, [clientMode]: { run: saved.run, firstAudioMs: firstStart } }));
      setActiveRun(saved.run);
      setRecentRuns(saved.recentRuns);
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setErrorMsg(String(err));
      }
    } finally {
      if (controller.signal.aborted) return;
      setRunning(false);
      setActiveSentenceId(null);
      setActiveWordKey(null);
    }
  };

  const interrupted = trace.some((e) => e.kind === "HARNESS_DISCONNECT");
  const repeatId =
    observedSentences.find((s, i) => observedSentences.indexOf(s) !== i) ??
    (activeSentenceId && observedSentences.includes(activeSentenceId) ? activeSentenceId : null);
  const scenarioHint =
    scenario === "normal"
      ? "All three sentences should play exactly once."
      : scenario === "mid_stream_disconnect"
        ? "The stream will close after sentence " + dropAfter + ". Listen for a repeat."
        : "The last word arrives separately, without audio. Watch “aligned.”";
  const updateSettings = (apply: () => void) => {
    apply();
    clearCurrentRunDisplay();
    setComparison({});
  };
  const waveId = activeSentenceId ?? observedSentences.at(-1);
  return (
    <section className="stream-lab" aria-label="Streaming API Sandbox">
      <div className="sl-head">
        <div>
          <h2 className="view-title">Streaming sandbox</h2>
          <p>Check what listeners hear after a successful API response.</p>
        </div>
        <div className="sl-actions">
          <div className="sl-tabs" role="group" aria-label="Playback speed">
            {[1, 4].map((rate) => (
              <button
                key={rate}
                data-testid={`speed-${rate}x`}
                aria-pressed={playbackSpeed === rate}
                disabled={running}
                onClick={() => {
                  if (rate !== playbackSpeed) updateSettings(() => setPlaybackSpeed(rate));
                }}
              >
                {rate}×
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn-primary sl-play"
            data-testid="run-stream-test"
            disabled={!fixture}
            onClick={() => (running ? stopRun() : void runStreamTest())}
          >
            <span aria-hidden="true">{running ? "■" : "▶"}</span>
            {running ? "Stop" : "Run & play"}
          </button>
        </div>
      </div>
      <div className="sl-controls" data-testid="stream-toolbar">
        <div className="sl-tabs" role="group" aria-label="Stream scenario">
          {(Object.keys(scenarios) as StreamScenario[]).map((sc) => (
            <button
              key={sc}
              type="button"
              data-testid={`scenario-${sc}`}
              aria-pressed={scenario === sc}
              disabled={running}
              onClick={() => handleSelectScenario(sc)}
            >
              {scenarios[sc]}
            </button>
          ))}
        </div>
        <div className="sl-options">
          {scenario === "mid_stream_disconnect" && (
            <label>
              Drop after
              <select
                data-testid="drop-after"
                value={dropAfter}
                disabled={running}
                onChange={(e) => updateSettings(() => setDropAfter(Number(e.target.value)))}
              >
                <option value="1">Sentence 1</option>
                <option value="2">Sentence 2</option>
              </select>
            </label>
          )}
          <label>
            Chunk delay
            <select
              data-testid="delay-ms"
              value={delayMs}
              disabled={running}
              onChange={(e) => updateSettings(() => setDelayMs(Number(e.target.value)))}
            >
              {[0, 150, 400, 900].map((ms) => (
                <option key={ms} value={ms}>
                  {ms} ms
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      {errorMsg && (
        <div role="alert" className="sl-error">
          {errorMsg}
        </div>
      )}
      <div className="sl-stage" data-testid="stream-reader-stage">
        <div className="sl-transcript">
          <div className="sl-row">
            <strong>Transcript</strong>
            <span>
              {highlightedKeys.size} / {fixture?.totalExpectedWords ?? 0} words highlighted
            </span>
          </div>
          {fixture?.sentences.map((s, i) => (
            <div
              key={s.sentenceId}
              className="sl-line"
              data-repeat={repeatId === s.sentenceId}
              data-active={activeSentenceId === s.sentenceId}
            >
              <b>{i + 1}</b>
              <div>
                {s.words.map((w) => {
                  const key = `${w.start}:${w.end}:${w.value}`;
                  const status =
                    key === activeWordKey
                      ? "active-word"
                      : missedKeys.has(key)
                        ? "missed-word"
                        : highlightedKeys.has(key)
                          ? "highlighted"
                          : "";
                  return (
                    <React.Fragment key={key}>
                      <span data-word={w.value} className={"word-token " + status}>
                        {w.value}
                      </span>{" "}
                    </React.Fragment>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        <div className="sl-playback">
          <div className="sl-row">
            <strong>
              {running
                ? repeatId === activeSentenceId && activeSentenceId
                  ? "Repeated audio"
                  : activeSentenceId
                    ? "Playing " + activeSentenceId
                    : interrupted && observedSentences.length === dropAfter
                      ? "Reconnecting…"
                      : "Waiting for audio"
                : currentRun
                  ? "Playback result"
                  : "Audio preview"}
            </strong>
            <span>{interrupted ? "Reconnected" : "Local WAV"}</span>
          </div>
          <div
            className="sl-wave"
            ref={waveRef}
            data-repeat={Boolean(waveId && repeatId === waveId)}
            aria-hidden="true"
          >
            <svg
              viewBox="0 0 464 64"
              width="100%"
              height="64"
              preserveAspectRatio="none"
              fill="none"
              strokeWidth="2.6"
              strokeLinecap="round"
            >
              <path d={wave} stroke="#b7c6fc" />
              <path
                d={wave}
                stroke="currentColor"
                style={{ clipPath: "inset(0 calc(100% - var(--progress)) 0 0)" }}
              />
            </svg>
          </div>
          <div className="sl-row">
            <span>First audio</span>
            <strong>{firstAudioMs === null ? "—" : firstAudioMs + " ms"}</strong>
          </div>
          <div className="sl-row">
            <span>Played</span>
            <strong data-testid="observed-sentence-order">{observedSentences.join(" → ") || "—"}</strong>
          </div>
          <div className="sl-row">
            <span>Last word highlighted</span>
            <strong data-testid="observed-final-word">{currentRun?.observedFinalHighlightWord ?? "—"}</strong>
          </div>
        </div>
      </div>
      <div className="sl-compare" role="group" aria-label="Client implementation">
        {(["broken", "corrected"] as const).map((mode) => {
          const selected = mode === clientMode;
          const live = selected && (running || !!currentRun);
          const sample = comparison[mode];
          const run = live ? currentRun : sample?.run;
          const order = live ? observedSentences : (run?.observedSentenceOrder ?? []);
          return (
            <button
              type="button"
              data-testid={"client-" + mode}
              key={mode}
              aria-pressed={selected}
              disabled={running}
              onClick={() => handleSelectClientMode(mode)}
            >
              <span className="sl-row">
                <b>{clients[mode]}</b>
                <span>
                  {live && running
                    ? "Running"
                    : run
                      ? (live ? "This run" : "Last run") + " · " + (run.passed ? "Passed" : "Failed")
                      : selected
                        ? "Selected"
                        : "Select to test"}
                </span>
              </span>
              <span className="sl-seq">
                {order.length > 0 ? (
                  order.map((sid, i) => (
                    <React.Fragment key={i}>
                      {i > 0 && (
                        <span className="sl-arrow">
                          {scenario === "mid_stream_disconnect" && i === dropAfter ? "↻" : "→"}
                        </span>
                      )}
                      <span className="sl-node" data-repeat={order.indexOf(sid) < i}>
                        {sid.replace(/^s/, "")}
                        {order.indexOf(sid) < i ? " repeated" : ""}
                      </span>
                    </React.Fragment>
                  ))
                ) : (
                  <span>
                    {scenario === "marks_only_final_chunk"
                      ? mode === "broken"
                        ? "Ignore empty audio chunks"
                        : "Merge the final timestamp"
                      : mode === "broken"
                        ? "Retry from the previous sentence"
                        : "Resume after confirmed playback"}
                  </span>
                )}
                {run && (
                  <span className="sl-count">
                    {run.totalHighlightedWords}/{run.totalExpectedWords} words
                    {sample?.firstAudioMs != null ? " · " + sample.firstAudioMs + " ms" : ""}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      <div
        className="sl-banner"
        data-testid="stream-verdict-banner"
        data-verdict-state={currentRun ? (currentRun.passed ? "pass" : "fail") : "not-run"}
        role="status"
      >
        <b data-testid="verdict-status-badge">
          {currentRun ? (currentRun.passed ? "VERIFIED PASS" : "FAIL") : running ? "Playing" : "Not yet run"}
        </b>
        {currentRun ? (
          <span>
            HTTP {currentRun.httpStatus} · {summarizeRun(currentRun)}
          </span>
        ) : (
          <span>
            {scenarios[scenario]} · {scenarioHint}
          </span>
        )}
      </div>
      <details className="tech-drawer" data-testid="stream-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            {trace.length} trace events · {recentRuns.length} saved runs
          </span>
        </summary>
        <div className="tech-drawer-body">
          <div>
            Last confirmed chunk (zero-based){" "}
            <strong data-testid="confirmed-chunk-index">{confirmedBoundary}</strong>
          </div>
          {previousRun && !running && (
            <span data-testid="previous-run-note">
              Previous run · {scenarios[previousRun.scenario]} · {clients[previousRun.clientMode]} (
              {previousRun.passed ? "PASS" : "FAIL"})
            </span>
          )}
          {currentRun && (
            <>
              <div data-testid="playback-check-detail">
                Playback{" "}
                {currentRun.playbackFailures.length
                  ? "FAIL " + currentRun.playbackFailures.join(" ")
                  : "PASS"}
              </div>
              <div data-testid="timestamp-check-detail">
                Highlights{" "}
                {currentRun.timestampFailures.length
                  ? "FAIL " + currentRun.timestampFailures.join(" ")
                  : "PASS"}
              </div>
            </>
          )}
          <p className="card-desc" style={{ margin: 0 }}>
            Local mock of <code className="mono">POST /v1/audio/stream/with-timestamps</code> streaming
            offline WAV fixtures over SSE. Disconnect injection and resume headers (
            <code className="mono">X-Harness-Resume-After-Chunk</code>) belong strictly to this local test
            harness.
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
                        Run a stream test above to record SSE chunks, playback completion, and applied
                        highlights.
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
                              entry.kind === "HIGHLIGHT_DROPPED" || entry.kind === "BROWSER_AUDIO_FAILED"
                                ? "pill-danger"
                                : entry.kind === "HARNESS_DISCONNECT" || entry.kind === "CLIENT_RECONNECT"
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
