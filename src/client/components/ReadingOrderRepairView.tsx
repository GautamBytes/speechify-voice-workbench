import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PdfOrderMode, PdfReadingBlock, PdfWorkbenchPayload } from "../../shared/types";
import { fetchPdfWorkbench, updatePdfState } from "../api";
import {
  renderLocalPdfToCanvas,
  type RenderedPdfResult,
  type RenderedPdfWordBox
} from "../pdfCanvasRenderer";

interface MatchedWordHotspot {
  block: PdfReadingBlock;
  wordIndex: number;
  wordValue: string;
  box: RenderedPdfWordBox;
}

function normalizeWord(w: string): string {
  return w.replace(/[^a-zA-Z0-9=()-]/g, "").toLowerCase();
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

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const wordTimerRef = useRef<number | null>(null);
  const playingRef = useRef(false);
  const latestDataRef = useRef<PdfWorkbenchPayload | null>(null);
  const persistSeqRef = useRef(0);

  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  useEffect(() => {
    const flushOnUnload = () => {
      const latest = latestDataRef.current;
      if (!latest) return;
      const payload = JSON.stringify({
        activeBlockId: latest.savedState.activeBlockId,
        activeWordIndex: latest.savedState.activeWordIndex,
        activeCharOffset: latest.savedState.activeCharOffset
      });
      if (typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon(
          "/api/pdf/state",
          new Blob([payload], { type: "application/json" })
        );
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
    let active = true;
    stopAudioOnly();
    fetchPdfWorkbench()
      .then((payload) => {
        if (!active) return;
        setData(payload);
        setSelectedListBlockId(payload.savedState.activeBlockId);
        setLastSpokenSequence([]);
      })
      .catch((err: unknown) => {
        if (active) setErrorMsg(String(err));
      });
    return () => {
      active = false;
      stopAudioOnly();
    };
  }, [resetEpoch]);

  useEffect(() => {
    if (!data?.pdfUrl || !canvasRef.current) return;
    let active = true;
    setPdfRenderError(null);
    renderLocalPdfToCanvas(data.pdfUrl, canvasRef.current)
      .then((result) => {
        if (active) setPdfRenderInfo(result);
      })
      .catch((err: unknown) => {
        if (active) setPdfRenderError(String(err));
      });
    return () => {
      active = false;
    };
  }, [data?.pdfUrl]);

  const stopAudioOnly = () => {
    playingRef.current = false;
    setIsPlaying(false);
    if (wordTimerRef.current !== null) {
      window.clearInterval(wordTimerRef.current);
      wordTimerRef.current = null;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current.src = "";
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
      setLastSpokenSequence([]);
    }
  };

  const handleToggleSkip = async () => {
    if (!data) return;
    stopAudioOnly();
    await persistPatch({ skipHeaderFooter: !data.savedState.skipHeaderFooter });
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

  const handleMoveBlock = async (blockId: string, direction: -1 | 1) => {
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

    const skippedIds = data.blocks
      .map((b) => b.blockId)
      .filter((id) => !reorderedVisible.includes(id));

    await persistPatch({
      orderMode: "custom",
      customBlockOrder: [...reorderedVisible, ...skippedIds]
    });
  };

  const playSequence = async (fromStart: boolean) => {
    if (!data || isPlaying) return;
    const ordered = data.orderedBlocks;
    if (ordered.length === 0) return;

    let startIdx = fromStart
      ? 0
      : ordered.findIndex((b) => b.blockId === data.savedState.activeBlockId);
    if (startIdx === -1) startIdx = 0;

    playingRef.current = true;
    setIsPlaying(true);
    const spokenSeq: string[] = [];
    setLastSpokenSequence([]);

    for (let i = startIdx; i < ordered.length; i += 1) {
      if (!playingRef.current) break;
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

      await new Promise<void>((resolve) => {
        const audio = new Audio(`/api/audio/${block.audioFilename}`);
        audio.playbackRate = playbackSpeed;
        audioElRef.current = audio;

        const startTimeSec = (startWord?.start_time ?? 0) / 1000;
        const totalDurationMs = Math.max(250, block.durationMs / playbackSpeed);
        const startWall = performance.now();
        let currentIdx = startWordIdx;

        const finish = () => {
          if (wordTimerRef.current !== null) {
            window.clearInterval(wordTimerRef.current);
            wordTimerRef.current = null;
          }
          resolve();
        };

        const syncWordTick = () => {
          if (!playingRef.current) {
            finish();
            return;
          }
          const elapsedAudioMs =
            audio.currentTime > 0
              ? audio.currentTime * 1000
              : (startWord?.start_time ?? 0) + (performance.now() - startWall) * playbackSpeed;

          let nextIdx = currentIdx;
          for (let wi = startWordIdx; wi < block.words.length; wi += 1) {
            if (elapsedAudioMs >= block.words[wi].start_time) {
              nextIdx = wi;
            }
          }
          if (nextIdx !== currentIdx) {
            currentIdx = nextIdx;
            const w = block.words[nextIdx];
            setData((prev) =>
              prev
                ? {
                    ...prev,
                    savedState: {
                      ...prev.savedState,
                      activeBlockId: block.blockId,
                      activeWordIndex: nextIdx,
                      activeCharOffset: w.start
                    }
                  }
                : prev
            );
            persistLivePosition(block.blockId, nextIdx, w.start);
          }
        };

        wordTimerRef.current = window.setInterval(syncWordTick, 80);

        audio.addEventListener(
          "loadedmetadata",
          () => {
            if (startTimeSec > 0 && startTimeSec < audio.duration - 0.1) {
              audio.currentTime = startTimeSec;
            }
          },
          { once: true }
        );
        audio.addEventListener("ended", finish, { once: true });
        audio.addEventListener("error", () => {
          window.setTimeout(finish, totalDurationMs);
        });

        audio.play().catch(() => {
          window.setTimeout(finish, totalDurationMs);
        });
      });

      const latest = latestDataRef.current;
      if (latest && !playingRef.current) {
        await updatePdfState({
          activeBlockId: latest.savedState.activeBlockId,
          activeWordIndex: latest.savedState.activeWordIndex,
          activeCharOffset: latest.savedState.activeCharOffset
        });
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

  const hasGutterJump =
    data &&
    data.orderedBlocks.findIndex((b) => b.blockId === "blk_col2_a") <
      data.orderedBlocks.findIndex((b) => b.blockId === "blk_col1_b");

  return (
    <section aria-label="Reading Order Repair">
      {/* Compact Audio & Reading-Order Toolbar Directly Above the PDF */}
      <div className="toolbar-bar" data-testid="pdf-toolbar">
        <div className="toolbar-group">
          {!isPlaying ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="pdf-play-btn"
              onClick={() => void playSequence(false)}
            >
              Play
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              data-testid="pdf-pause-btn"
              onClick={() => void pausePlayback()}
            >
              Pause
            </button>
          )}

          <button
            type="button"
            className="btn btn-sm"
            data-testid="pdf-speed-btn"
            aria-label="Toggle playback speed"
            onClick={() => setPlaybackSpeed((s) => (s === 1.0 ? 2.5 : 1.0))}
          >
            {playbackSpeed}x
          </button>

          <span className="toolbar-divider" aria-hidden="true" />

          <div className="segmented" role="group" aria-label="Reading order">
            <button
              type="button"
              data-testid="order-mode-row"
              className={`segment-btn ${data?.savedState.orderMode === "row" ? "active-danger" : ""}`}
              onClick={() => void handleOrderMode("row")}
            >
              Row order
            </button>
            <button
              type="button"
              data-testid="order-mode-column"
              className={`segment-btn ${data?.savedState.orderMode === "column" ? "active-success" : ""}`}
              onClick={() => void handleOrderMode("column")}
            >
              Column order
            </button>
          </div>

          <label className="toggle-checkbox">
            <input
              type="checkbox"
              data-testid="toggle-skip-header-footer"
              checked={Boolean(data?.savedState.skipHeaderFooter)}
              onChange={() => void handleToggleSkip()}
            />
            <span>Skip headers and footers</span>
          </label>
        </div>

        <div className="toolbar-group">
          <span
            className={`pill ${hasGutterJump ? "pill-warning" : "pill-success"}`}
            data-testid="pdf-order-status"
          >
            {hasGutterJump ? "Warning: jumps gutter" : "Continuous columns"}
          </span>
          {data && (
            <span className="pill pill-accent tabular" data-testid="pdf-anchor-banner">
              {activeBlock?.label ?? data.savedState.activeBlockId} · word #
              {data.savedState.activeWordIndex + 1} (&ldquo;{activeWord?.value ?? ""}&rdquo;)
            </span>
          )}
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

          <div className="pdf-canvas-stage" data-testid="pdf-canvas-stage">
            <canvas
              ref={canvasRef}
              className="pdf-real-canvas"
              data-testid="real-pdf-canvas"
              aria-label="Rendered two-column synthetic PDF page"
            />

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
                    <div className="pdf-overlay-chip">
                      <span className={`order-badge ${isSkipped ? "skipped" : ""}`}>
                        {isSkipped ? "SKIP" : orderNum}
                      </span>
                    </div>
                    {block.hasProtectedInlineData && (
                      <span
                        className="pdf-overlay-inline-pill"
                        data-testid="protected-inline-badge"
                      >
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
                  spot.wordValue.includes("(n") ||
                  spot.wordValue === "=" ||
                  spot.wordValue.includes("412)");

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
                    onClick={() => void handleAnchorSelect(spot.block, spot.wordIndex)}
                  />
                );
              })}
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 0 }}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Reading sequence</h2>
              <p className="card-desc">
                Select a block to highlight it on the PDF, or reorder with ↑ / ↓ keys.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="pdf-play-from-start"
              disabled={isPlaying}
              onClick={() => void playSequence(true)}
            >
              Play from #1
            </button>
          </div>

          <div className="sequence-list" data-testid="pdf-sequence-list">
            {data?.orderedBlocks.map((block, index) => {
              const isAnchored = data.savedState.activeBlockId === block.blockId;
              const isSelected = selectedListBlockId === block.blockId;
              return (
                <div
                  key={block.blockId}
                  tabIndex={0}
                  data-testid={`seq-item-${block.blockId}`}
                  className={`sequence-item ${isAnchored ? "active" : ""} ${
                    isSelected ? "selected" : ""
                  }`}
                  onMouseEnter={() => setSelectedListBlockId(block.blockId)}
                  onFocus={() => setSelectedListBlockId(block.blockId)}
                  onClick={() => void handleAnchorSelect(block, 0)}
                  onKeyDown={(e) => {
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
        </div>
      </div>

      {/* Secondary Technical Details (Raw PDF link, Storage Anchor, Order IDs, Diagnostics) */}
      <details className="tech-drawer" data-testid="pdf-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            {data?.savedState.orderMode.toUpperCase() ?? "ROW"} ·{" "}
            {data?.savedState.activeBlockId ?? "—"}
          </span>
        </summary>
        <div className="tech-drawer-body">
          <div className="toolbar-group">
            {data && (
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
                PDF {pdfRenderInfo.pageWidthPt}×{pdfRenderInfo.pageHeightPt}pt ·{" "}
                {pdfRenderInfo.byteLength} bytes
              </span>
            )}
          </div>

          {data && (
            <div className="card-desc mono" style={{ margin: 0 }}>
              SQLite anchor: {data.savedState.activeBlockId} · word index{" "}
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
