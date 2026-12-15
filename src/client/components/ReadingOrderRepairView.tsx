import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PdfOrderMode, PdfReadingBlock, PdfWorkbenchPayload } from "../../shared/types";
import { fetchPdfWorkbench, updatePdfState } from "../api";
import { renderLocalPdf, type RenderedPdfResult, type RenderedPdfWordBox } from "../pdfCanvasRenderer";

import { importedPage, localOrder } from "../pdfLayout";
import "./pdfReader.css";

interface MatchedWordHotspot {
  block: PdfReadingBlock;
  wordIndex: number;
  wordValue: string;
  box: RenderedPdfWordBox;
}

function normalizeWord(w: string): string {
  return w.replace(/[^\p{L}\p{N}=()-]/gu, "").toLowerCase();
}

function matchBlocksToRenderedPdfWords(
  blocks: PdfReadingBlock[],
  pdfWords: RenderedPdfWordBox[]
): MatchedWordHotspot[] {
  const results: MatchedWordHotspot[] = [];

  for (const block of blocks) {
    const minX = block.box.xPct - 1;
    const maxX = block.box.xPct + block.box.wPct + 2;
    const minY = block.box.yPct - 1.5;
    const maxY = block.box.yPct + block.box.hPct + 2;

    const candidates = pdfWords.filter((pw) => {
      const cx = pw.xPct + pw.wPct / 2;
      const cy = pw.yPct + pw.hPct / 2;
      return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
    });

    let searchFrom = 0;
    for (let wi = 0; wi < block.words.length; wi += 1) {
      const targetNorm = normalizeWord(block.words[wi].value);
      let foundIdx = -1;
      for (let ci = searchFrom; ci < candidates.length; ci += 1) {
        if (normalizeWord(candidates[ci].text) === targetNorm) {
          foundIdx = ci;
          break;
        }
      }
      if (foundIdx !== -1) {
        results.push({
          block,
          wordIndex: wi,
          wordValue: block.words[wi].value,
          box: candidates[foundIdx]
        });
        searchFrom = foundIdx + 1;
      }
    }
  }

  return results;
}

export const ReadingOrderRepairView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [data, setData] = useState<PdfWorkbenchPayload | null>(null);
  const [pdfRenderInfo, setPdfRenderInfo] = useState<RenderedPdfResult | null>(null);
  const [pdfRenderError, setPdfRenderError] = useState<string | null>(null);
  const [selectedListBlockId, setSelectedListBlockId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1.0);
  const [lastSpokenSequence, setLastSpokenSequence] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [dragged, setDragged] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const session = useRef(0);
  const cancelPlayback = useRef<(() => void) | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const wordTimerRef = useRef<number | null>(null);

  const latestDataRef = useRef<PdfWorkbenchPayload | null>(null);
  const persistSeqRef = useRef(0);

  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  useEffect(() => {
    const flushOnUnload = () => {
      const latest = latestDataRef.current;
      if (!latest?.pdfUrl) return;
      const payload = JSON.stringify({
        activeBlockId: latest.savedState.activeBlockId,
        activeWordIndex: latest.savedState.activeWordIndex,
        activeCharOffset: latest.savedState.activeCharOffset
      });
      if (typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon("/api/pdf/state", new Blob([payload], { type: "application/json" }));
      }
    };
    window.addEventListener("pagehide", flushOnUnload);
    window.addEventListener("beforeunload", flushOnUnload);
    return () => {
      window.removeEventListener("pagehide", flushOnUnload);
      window.removeEventListener("beforeunload", flushOnUnload);
    };
  }, []);

  useEffect(() => {
    setFile(null);
  }, [resetEpoch]);
  useEffect(() => {
    if (file) window.speechSynthesis?.getVoices();
  }, [file]);
  useEffect(() => {
    let active = true;
    stopAudioOnly();
    ++persistSeqRef.current;
    setLoading(true);
    if (canvasRef.current) canvasRef.current.width = 0;
    setErrorMsg(null);
    setPdfRenderError(null);
    setPdfRenderInfo(null);
    setData(null);
    setLastSpokenSequence([]);
    async function showPage() {
      const sample = file ? null : await fetchPdfWorkbench();
      if (!active) return;
      const result = await renderLocalPdf(file ?? sample!.pdfUrl);
      if (!active || !canvasRef.current) return;
      const payload = sample ?? importedPage(file!.name, result.lines);
      const canvas = canvasRef.current;
      canvas.width = result.surface.width;
      canvas.height = result.surface.height;
      canvas.getContext("2d")?.drawImage(result.surface, 0, 0);
      setPdfRenderInfo(result);
      setData(payload);
      setSelectedListBlockId(payload.savedState.activeBlockId);
    }
    showPage()
      .catch((e: unknown) => {
        if (active) setPdfRenderError(e instanceof Error ? e.message : "Cannot read this PDF.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      stopAudioOnly();
    };
  }, [file, resetEpoch]);

  const stopAudioOnly = () => {
    ++session.current;
    cancelPlayback.current?.();
    cancelPlayback.current = null;

    setIsPlaying(false);
    if (wordTimerRef.current !== null) {
      window.clearInterval(wordTimerRef.current);
      wordTimerRef.current = null;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current.removeAttribute("src");
      audioElRef.current = null;
    }
  };

  const orderIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!data) return map;
    data.orderedBlocks.forEach((b, idx) => map.set(b.blockId, idx + 1));
    return map;
  }, [data]);

  const activeBlock = useMemo(() => {
    if (!data) return null;
    return data.blocks.find((b) => b.blockId === data.savedState.activeBlockId) ?? null;
  }, [data]);

  const activeWord = useMemo(() => {
    if (!activeBlock || !data) return null;
    return activeBlock.words[data.savedState.activeWordIndex] ?? activeBlock.words[0] ?? null;
  }, [activeBlock, data]);

  const wordHotspots = useMemo(() => {
    if (!data || !pdfRenderInfo) return [];
    return matchBlocksToRenderedPdfWords(data.blocks, pdfRenderInfo.wordBoxes);
  }, [data, pdfRenderInfo]);

  const persistLivePosition = (blockId: string, wordIndex: number, charOffset: number) => {
    fetch("/api/pdf/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        activeBlockId: blockId,
        activeWordIndex: wordIndex,
        activeCharOffset: charOffset
      }),
      keepalive: true
    }).catch(() => {
      // Non-blocking during playback
    });
  };

  const persistPatch = async (
    patch: Parameters<typeof updatePdfState>[0]
  ): Promise<PdfWorkbenchPayload | null> => {
    if (file && data) {
      const savedState = { ...data.savedState, ...patch };
      const next = { ...data, savedState, orderedBlocks: localOrder(data.blocks, savedState) };
      setData(next);
      return next;
    }
    const reqSeq = ++persistSeqRef.current;
    try {
      const updated = await updatePdfState(patch);
      if (reqSeq === persistSeqRef.current) {
        setData(updated);
      }
      setErrorMsg(null);
      return updated;
    } catch (err: unknown) {
      setErrorMsg(String(err));
      return null;
    }
  };

  const handleOrderMode = async (mode: PdfOrderMode) => {
    stopAudioOnly();
    const updated = await persistPatch({ orderMode: mode });
    if (updated) {
      setSelectedListBlockId(updated.savedState.activeBlockId);
      setLastSpokenSequence([]);
    }
  };

  const handleToggleSkip = async () => {
    if (!data) return;
    stopAudioOnly();
    const updated = await persistPatch({ skipHeaderFooter: !data.savedState.skipHeaderFooter });
    if (updated) setSelectedListBlockId(updated.savedState.activeBlockId);
  };

  const handleAnchorSelect = async (block: PdfReadingBlock, wordIndex: number) => {
    stopAudioOnly();
    setSelectedListBlockId(block.blockId);
    const word = block.words[wordIndex] ?? block.words[0];
    await persistPatch({
      activeBlockId: block.blockId,
      activeWordIndex: wordIndex,
      activeCharOffset: word?.start ?? 0
    });
  };

  const handleMoveBlock = async (blockId: string, direction: number) => {
    if (!data) return;
    stopAudioOnly();
    setSelectedListBlockId(blockId);
    const visibleIds = data.orderedBlocks.map((b) => b.blockId);
    const idx = visibleIds.indexOf(blockId);
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= visibleIds.length) return;

    const reorderedVisible = [...visibleIds];
    const [moved] = reorderedVisible.splice(idx, 1);
    reorderedVisible.splice(targetIdx, 0, moved);

    const skippedIds = data.blocks.map((b) => b.blockId).filter((id) => !reorderedVisible.includes(id));

    await persistPatch({
      orderMode: "custom",
      customBlockOrder: [
        ...skippedIds.filter((id) => data.blocks.find((b) => b.blockId === id)?.kind === "header"),
        ...reorderedVisible,
        ...skippedIds.filter((id) => data.blocks.find((b) => b.blockId === id)?.kind !== "header")
      ]
    });
  };

  const playSequence = async (fromStart: boolean) => {
    if (!data || isPlaying) return;
    const ordered = data.orderedBlocks;
    if (ordered.length === 0) return;

    let startIdx = fromStart ? 0 : ordered.findIndex((b) => b.blockId === data.savedState.activeBlockId);
    if (startIdx === -1) startIdx = 0;

    const run = ++session.current;
    setErrorMsg(null);
    const localVoice =
      file && window.speechSynthesis?.getVoices().find((v) => v.localService && v.lang.startsWith("en"));
    if (file && !localVoice) {
      setErrorMsg("Playback requires a local English voice on this device. You can still edit the order.");
      return;
    }

    setIsPlaying(true);
    const spokenSeq: string[] = [];
    setLastSpokenSequence([]);

    for (let i = startIdx; i < ordered.length; i += 1) {
      if (session.current !== run) return;
      const block = ordered[i];
      setSelectedListBlockId(block.blockId);
      const startWordIdx =
        !fromStart && i === startIdx && block.blockId === data.savedState.activeBlockId
          ? data.savedState.activeWordIndex
          : 0;

      spokenSeq.push(block.blockId);
      setLastSpokenSequence([...spokenSeq]);

      const startWord = block.words[startWordIdx] ?? block.words[0];
      await persistPatch({
        activeBlockId: block.blockId,
        activeWordIndex: startWordIdx,
        activeCharOffset: startWord?.start ?? 0
      });

      if (run !== session.current) return;
      const mark = (wordIndex: number) => {
        if (run !== session.current) return;
        const active = {
          activeBlockId: block.blockId,
          activeWordIndex: wordIndex,
          activeCharOffset: block.words[wordIndex].start
        };
        setData((prev) => (prev ? { ...prev, savedState: { ...prev.savedState, ...active } } : prev));
        if (!file) persistLivePosition(block.blockId, wordIndex, active.activeCharOffset);
      };
      const ok = await new Promise<boolean>((resolve) => {
        const finish = (success: boolean) => {
          if (run !== session.current) return;
          cancelPlayback.current = null;
          if (wordTimerRef.current !== null) window.clearInterval(wordTimerRef.current);
          wordTimerRef.current = null;
          resolve(success);
        };
        if (localVoice) {
          const phrase = new SpeechSynthesisUtterance(block.text.slice(startWord.start));
          phrase.voice = localVoice;
          phrase.rate = playbackSpeed;
          phrase.onboundary = (e) => {
            const pos = e.charIndex + startWord.start;
            const idx = block.words.findIndex((w) => pos >= w.start && pos < w.end);
            if (idx >= 0) mark(idx);
          };
          phrase.onend = () => finish(true);
          phrase.onerror = () => finish(false);
          cancelPlayback.current = () => {
            window.speechSynthesis.cancel();
            resolve(false);
          };
          window.speechSynthesis.speak(phrase);
          return;
        }
        const audio = new Audio("/api/audio/" + block.audioFilename);
        audioElRef.current = audio;
        audio.playbackRate = playbackSpeed;
        let idx = startWordIdx;
        cancelPlayback.current = () => resolve(false);
        wordTimerRef.current = window.setInterval(() => {
          while (idx + 1 < block.words.length && audio.currentTime * 1000 >= block.words[idx + 1].start_time)
            mark(++idx);
        }, 40);
        audio.currentTime = startWord.start_time / 1000;
        audio.onended = () => finish(true);
        audio.onerror = () => finish(false);
        audio.play().catch(() => finish(false));
      });
      if (session.current !== run) return;
      if (!ok) {
        setErrorMsg("Audio playback failed. Select a passage to try again.");
        break;
      }
    }
    stopAudioOnly();
  };

  const pausePlayback = async () => {
    const latest = latestDataRef.current;
    stopAudioOnly();
    if (latest) {
      await persistPatch({
        activeBlockId: latest.savedState.activeBlockId,
        activeWordIndex: latest.savedState.activeWordIndex,
        activeCharOffset: latest.savedState.activeCharOffset
      });
    }
  };

  const stepNextWord = async () => {
    if (!data || !activeBlock) return;
    stopAudioOnly();
    const nextIdx =
      activeBlock.words.length > 0
        ? Math.min(data.savedState.activeWordIndex + 1, activeBlock.words.length - 1)
        : 0;
    const w = activeBlock.words[nextIdx];
    await persistPatch({
      activeBlockId: activeBlock.blockId,
      activeWordIndex: nextIdx,
      activeCharOffset: w?.start ?? 0
    });
  };

  const bodyBlocks = data?.orderedBlocks.filter((b) => b.kind === "body") ?? [];
  const hasGutterJump = bodyBlocks.some((block, i) => block.column === 2 && bodyBlocks[i + 1]?.column === 1);
  const densePage = !!file && bodyBlocks.length > 10;
  const twoColumns = bodyBlocks.some((b) => b.column === 2);
  const totalWords = data?.orderedBlocks.reduce((n, b) => n + b.words.length, 0) ?? 0;
  const progress =
    activeBlock && data
      ? data.orderedBlocks
          .slice(
            0,
            data.orderedBlocks.findIndex((b) => b.blockId === activeBlock.blockId)
          )
          .reduce((n, b) => n + b.words.length, 0) +
        data.savedState.activeWordIndex +
        1
      : 0;
  const ratio = pdfRenderInfo ? pdfRenderInfo.pageWidthPt / pdfRenderInfo.pageHeightPt : 612 / 792;
  return (
    <section className={file ? "reader rd-local" : "reader"} aria-label="Reading Order Repair">
      <div className="rd-head" data-testid="pdf-toolbar">
        <div>
          <h2 className="view-title">Repair reading order</h2>
          <p>
            {file
              ? file.name + " · First page only · On this device"
              : "Select a word to listen from there. Your place saves automatically."}
          </p>
        </div>
        <div className="rd-controls">
          {file && (
            <button className="btn" onClick={() => setFile(null)}>
              Use sample
            </button>
          )}
          <label className="btn rd-upload">
            Open PDF
            <input
              aria-label="Open PDF"
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => {
                const chosen = e.target.files?.[0];
                if (chosen) setFile(chosen);
                e.target.value = "";
              }}
            />
          </label>
          <div className="rd-switch" role="group" aria-label="Reading order">
            {(["row", "column"] as const).map((mode) => (
              <button
                key={mode}
                data-testid={"order-mode-" + mode}
                aria-pressed={data?.savedState.orderMode === mode}
                disabled={!data || (mode === "column" && !twoColumns)}
                onClick={() => void handleOrderMode(mode)}
              >
                {mode === "row" ? "Row order" : "Column order"}
              </button>
            ))}
          </div>
        </div>
      </div>
      {errorMsg && (
        <div className="verdict-card fail" role="alert">
          {errorMsg}
        </div>
      )}

      {/* First-Screen Split View: Rendered Local PDF + Linked Reading Sequence */}
      <div className="pdf-workspace">
        <div className="pdf-page-card" aria-label="Rendered local PDF with narration overlay">
          {pdfRenderError && (
            <div className="verdict-card fail" role="alert">
              PDF render error: {pdfRenderError}
            </div>
          )}

          <div
            className="pdf-canvas-stage"
            style={{ aspectRatio: ratio, maxWidth: "calc(var(--sheet-height) * " + ratio + ")" }}
            data-testid="pdf-canvas-stage"
          >
            <canvas
              ref={canvasRef}
              className="pdf-real-canvas"
              data-testid="real-pdf-canvas"
              aria-label={data?.title ?? "PDF page"}
            />

            {loading && (
              <div className="rd-loading" role="status">
                Rendering page…
              </div>
            )}
            {twoColumns && (
              <svg className="rd-route" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                {bodyBlocks.slice(1).map((block, i) => {
                  const prev = bodyBlocks[i],
                    a = prev.box,
                    b = block.box;
                  const across = prev.column !== block.column,
                    reverse = prev.column > block.column;
                  if (!prev.column || !block.column || (densePage && prev.blockId !== selectedListBlockId))
                    return null;
                  const right = prev.column === 1;
                  const x1 = across ? a.xPct + (right ? a.wPct : 0) : a.xPct + (file ? 2 : a.wPct - 2);
                  const y1 = across ? a.yPct + a.hPct * (reverse ? 0.72 : 0.37) : a.yPct + a.hPct;
                  const x2 = across ? b.xPct + (right ? 0 : b.wPct) : b.xPct + (file ? 2 : b.wPct - 2);
                  const y2 = across ? b.yPct + b.hPct * (reverse ? 0.72 : 0.37) : b.yPct;
                  const color = hasGutterJump && across ? "#e64c36" : "var(--accent)";
                  return (
                    <g key={prev.blockId + block.blockId} stroke={color} fill="none" strokeWidth=".5">
                      <path
                        d={
                          across
                            ? "M" + x1 + " " + y1 + " H" + (x1 + x2) / 2 + " V" + y2 + " H" + x2
                            : "M" + x1 + " " + y1 + " L" + x2 + " " + y2
                        }
                      />
                      <path
                        transform={
                          "translate(" +
                          x2 +
                          " " +
                          y2 +
                          ") rotate(" +
                          (across ? (reverse ? 180 : 0) : y2 > y1 ? 90 : -90) +
                          ")"
                        }
                        d="M-1.5 -1 L0 0 L-1.5 1"
                      />
                    </g>
                  );
                })}
              </svg>
            )}
            <div className="pdf-overlay-layer" data-testid="pdf-overlay-layer">
              {data?.blocks.map((block) => {
                const orderNum = orderIndexMap.get(block.blockId);
                const isSkipped = orderNum === undefined;
                const isAnchored = data.savedState.activeBlockId === block.blockId;
                const isLinked = selectedListBlockId === block.blockId;

                return (
                  <div
                    key={block.blockId}
                    data-testid={`pdf-block-${block.blockId}`}
                    data-linked={isLinked ? "true" : "false"}
                    className={`pdf-overlay-block ${isAnchored ? "is-anchored" : ""} ${
                      isLinked ? "is-linked" : ""
                    } ${isSkipped ? "is-skipped" : ""}`}
                    style={{
                      left: `${block.box.xPct}%`,
                      top: `${block.box.yPct}%`,
                      width: `${block.box.wPct}%`,
                      height: `${block.box.hPct}%`
                    }}
                  >
                    <div className="pdf-overlay-chip" hidden={densePage && !isLinked && !isAnchored}>
                      <span className={`order-badge ${isSkipped ? "skipped" : ""}`}>
                        {isSkipped ? "SKIP" : orderNum}
                      </span>
                    </div>
                    {block.hasProtectedInlineData && (
                      <span className="pdf-overlay-inline-pill" data-testid="protected-inline-badge">
                        Kept: {block.hasProtectedInlineData}
                      </span>
                    )}
                  </div>
                );
              })}

              {wordHotspots.map((spot) => {
                const isWordActive =
                  data?.savedState.activeBlockId === spot.block.blockId &&
                  data?.savedState.activeWordIndex === spot.wordIndex;
                const isProtectedToken =
                  !!spot.block.hasProtectedInlineData &&
                  (spot.wordValue.includes("(n") ||
                    spot.wordValue === "=" ||
                    spot.wordValue.includes("412)"));

                return (
                  <button
                    key={`${spot.block.blockId}-w-${spot.wordIndex}`}
                    type="button"
                    data-testid={`pdf-word-${spot.block.blockId}-${spot.wordIndex}`}
                    aria-label={`${spot.block.label}: ${spot.wordValue}`}
                    title={`Jump to "${spot.wordValue}"`}
                    className={`pdf-word-hotspot ${isWordActive ? "active" : ""} ${
                      isProtectedToken ? "protected-inline" : ""
                    }`}
                    style={{
                      left: `${spot.box.xPct}%`,
                      top: `${spot.box.yPct}%`,
                      width: `${spot.box.wPct}%`,
                      height: `${spot.box.hPct}%`
                    }}
                    disabled={!orderIndexMap.has(spot.block.blockId)}
                    tabIndex={isWordActive ? 0 : -1}
                    onKeyDown={(e) => {
                      const target =
                        spot.wordIndex + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0);
                      if (target === spot.wordIndex || !spot.block.words[target]) return;
                      e.preventDefault();
                      const sibling =
                        e.key === "ArrowRight"
                          ? e.currentTarget.nextElementSibling
                          : e.currentTarget.previousElementSibling;
                      if (sibling instanceof HTMLButtonElement) sibling.focus();
                      void handleAnchorSelect(spot.block, target);
                    }}
                    onClick={() => void handleAnchorSelect(spot.block, spot.wordIndex)}
                  />
                );
              })}
            </div>
          </div>
        </div>

        <div className="rd-side">
          <div className={"rd-suggest " + (hasGutterJump ? "rd-warning" : "")}>
            <div>
              <strong data-testid="pdf-order-status">
                {!data
                  ? "Reading order"
                  : hasGutterJump
                    ? "Reading jumps across columns"
                    : twoColumns
                      ? "Continuous columns"
                      : "Single column"}
              </strong>
              <p>
                {!data
                  ? "Choose a text PDF or use the sample."
                  : hasGutterJump
                    ? "Finish the left column before starting the right."
                    : twoColumns
                      ? "The left column finishes before the right begins."
                      : "Review the detected sections before listening."}
              </p>
            </div>
            {hasGutterJump && (
              <button
                className="btn btn-primary"
                data-testid="repair-order"
                onClick={() => void handleOrderMode("column")}
              >
                Repair order
              </button>
            )}
          </div>
          <div className="rd-heading">
            <h3>Reading sequence</h3>
            {!file && (
              <label className="toggle-checkbox">
                <input
                  type="checkbox"
                  data-testid="toggle-skip-header-footer"
                  checked={Boolean(data?.savedState.skipHeaderFooter)}
                  onChange={() => void handleToggleSkip()}
                />{" "}
                Skip headers and footers
              </label>
            )}
          </div>
          <div className="sequence-list" data-testid="pdf-sequence-list">
            {data?.orderedBlocks.map((block, index) => {
              const isAnchored = data.savedState.activeBlockId === block.blockId;
              const isSelected = selectedListBlockId === block.blockId;
              return (
                <div
                  key={block.blockId}
                  tabIndex={0}
                  draggable
                  data-drop={dropTarget === block.blockId}
                  onDragStart={(event) => {
                    setDragged(block.blockId);
                    event.dataTransfer.setData("text/plain", block.blockId);
                  }}
                  onDragOver={(event) => {
                    if (dragged) {
                      event.preventDefault();
                      setDropTarget(block.blockId);
                    }
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setDropTarget(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragged && dragged !== block.blockId)
                      void handleMoveBlock(
                        dragged,
                        index - data.orderedBlocks.findIndex((b) => b.blockId === dragged)
                      );
                    setDragged(null);
                    setDropTarget(null);
                  }}
                  data-testid={`seq-item-${block.blockId}`}
                  className={`sequence-item ${isAnchored ? "active" : ""} ${isSelected ? "selected" : ""}`}
                  onMouseEnter={() => setSelectedListBlockId(block.blockId)}
                  onFocus={() => setSelectedListBlockId(block.blockId)}
                  onClick={() => void handleAnchorSelect(block, 0)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void handleAnchorSelect(block, 0);
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      void handleMoveBlock(block.blockId, -1);
                    } else if (e.key === "ArrowDown") {
                      e.preventDefault();
                      void handleMoveBlock(block.blockId, 1);
                    }
                  }}
                >
                  <div className="sequence-item-main">
                    <div className="sequence-item-title">
                      <span className="order-badge">{index + 1}</span>
                      <span>{block.label}</span>
                      {isAnchored && <span className="pill pill-accent">Listening here</span>}
                    </div>
                    <div className="sequence-item-preview">{block.text}</div>
                  </div>
                  <div className="sequence-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`Move ${block.label} up`}
                      data-testid={`move-up-${block.blockId}`}
                      disabled={index === 0}
                      onClick={() => void handleMoveBlock(block.blockId, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`Move ${block.label} down`}
                      data-testid={`move-down-${block.blockId}`}
                      disabled={index === data.orderedBlocks.length - 1}
                      onClick={() => void handleMoveBlock(block.blockId, 1)}
                    >
                      ↓
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="rd-help">Drag to reorder or focus a section and press ↑ or ↓.</p>
          <div className="rd-player" role="group" aria-label="PDF playback">
            <button
              type="button"
              className="rd-start"
              data-testid="pdf-play-from-start"
              title="Play from the beginning"
              aria-label="Play from the beginning"
              disabled={!data || isPlaying}
              onClick={() => void playSequence(true)}
            >
              ↤
            </button>
            <button
              type="button"
              className="rd-play"
              data-testid={isPlaying ? "pdf-pause-btn" : "pdf-play-btn"}
              disabled={!data}
              onClick={() => (isPlaying ? void pausePlayback() : void playSequence(false))}
            >
              {isPlaying ? "Ⅱ　Pause" : "▶　Play"}
            </button>
            <div className="rd-track">
              <span data-testid="pdf-anchor-banner">
                {activeBlock?.label} · word #{(data?.savedState.activeWordIndex ?? 0) + 1} (“
                {activeWord?.value}”)
              </span>
              <progress aria-label="Reading progress" value={progress} max={totalWords || 1} />
            </div>
            <button
              type="button"
              className="rd-speed"
              data-testid="pdf-speed-btn"
              disabled={isPlaying && !!file}
              aria-label="Toggle playback speed"
              onClick={() => {
                const speed = playbackSpeed === 1 ? 2.5 : 1;
                setPlaybackSpeed(speed);
                if (audioElRef.current) audioElRef.current.playbackRate = speed;
              }}
            >
              {playbackSpeed}×
            </button>
          </div>
        </div>
      </div>

      {/* Secondary Technical Details (Raw PDF link, Storage Anchor, Order IDs, Diagnostics) */}
      <details className="tech-drawer" data-testid="pdf-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            {data?.savedState.orderMode.toUpperCase() ?? "ROW"} · {data?.savedState.activeBlockId ?? "—"}
          </span>
        </summary>
        <div className="tech-drawer-body">
          <div className="toolbar-group">
            {data?.pdfUrl && (
              <a
                href={data.pdfUrl}
                target="_blank"
                rel="noreferrer"
                className="btn btn-sm"
                data-testid="open-raw-pdf"
              >
                Open raw PDF ({data.pdfFilename})
              </a>
            )}
            <button
              type="button"
              className="btn btn-sm"
              data-testid="pdf-step-word"
              disabled={isPlaying}
              onClick={() => void stepNextWord()}
            >
              Step word +1
            </button>
            {pdfRenderInfo && (
              <span className="pill pill-neutral mono">
                PDF {pdfRenderInfo.pageWidthPt}×{pdfRenderInfo.pageHeightPt}pt · {pdfRenderInfo.byteLength}{" "}
                bytes
              </span>
            )}
          </div>

          {data && (
            <div className="card-desc mono" style={{ margin: 0 }}>
              {file ? "Session" : "SQLite"} anchor · {data.savedState.activeBlockId} · word index{" "}
              {data.savedState.activeWordIndex} · char offset {data.savedState.activeCharOffset}
            </div>
          )}

          <div>
            <div className="metric-label" style={{ marginBottom: 4 }}>
              Active narration block IDs
            </div>
            <div className="callout-code" data-testid="pdf-active-order-ids">
              {data?.orderedBlocks.map((b) => b.blockId).join(" → ") ?? "—"}
            </div>
          </div>

          <div>
            <div className="metric-label" style={{ marginBottom: 4 }}>
              Last played audio sequence
            </div>
            <div className="callout-code" data-testid="pdf-last-spoken-order">
              {lastSpokenSequence.length > 0 ? lastSpokenSequence.join(" → ") : "—"}
            </div>
          </div>
        </div>
      </details>
    </section>
  );
};
