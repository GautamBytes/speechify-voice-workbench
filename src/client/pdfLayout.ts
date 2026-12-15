import type { PdfBlockBox, PdfReadingBlock, PdfWorkbenchPayload } from "../shared/types";

export interface PdfLine extends PdfBlockBox {
  text: string;
}

const right = (line: PdfLine) => line.xPct + line.wPct;
const bottom = (line: PdfLine) => line.yPct + line.hPct;
const byPosition = (a: PdfLine, b: PdfLine) => a.yPct - b.yPct || a.xPct - b.xPct;

function merge(a: PdfLine, b: PdfLine): PdfLine {
  const xPct = Math.min(a.xPct, b.xPct),
    yPct = Math.min(a.yPct, b.yPct);
  return {
    text: a.text + " " + b.text,
    xPct,
    yPct,
    wPct: Math.max(right(a), right(b)) - xPct,
    hPct: Math.max(bottom(a), bottom(b)) - yPct
  };
}

/** Detect a consistent gap between paired lines. Ignore titles spanning the page. */
function gutter(lines: PdfLine[]) {
  let bestScore = 1,
    best: number | undefined;
  for (let gap = 35; gap <= 65; gap++) {
    const left = lines.filter((l) => right(l) <= gap);
    const rightLines = lines.filter((l) => l.xPct >= gap + 1);
    const paired = left.filter((l) =>
      rightLines.some((r) => Math.abs(l.yPct - r.yPct) < Math.max(l.hPct, r.hPct))
    ).length;
    const score =
      paired - (lines.length - left.length - rightLines.length) * 0.35 - Math.abs(gap - 50) * 0.01;
    if (score > bestScore) {
      bestScore = score;
      best = gap;
    }
  }
  return best;
}

export function detectBlocks(items: PdfLine[]): PdfReadingBlock[] {
  const lines: PdfLine[] = [];
  for (const item of [...items].sort(byPosition)) {
    const prev = lines.at(-1);
    if (
      prev &&
      Math.abs(prev.yPct - item.yPct) < 0.35 * item.hPct &&
      item.xPct - right(prev) < 1.8 &&
      item.xPct >= prev.xPct
    )
      lines[lines.length - 1] = merge(prev, item);
    else lines.push(item);
  }
  const split = gutter(lines);
  const groups: { line: PdfLine; last: PdfLine; column: 0 | 1 | 2 }[] = [];
  for (const item of lines) {
    const column = split === undefined || right(item) <= split ? 1 : item.xPct > split ? 2 : 0;
    const prev = [...groups].reverse().find((g) => g.column === column);
    if (
      prev &&
      item.yPct - bottom(prev.last) < 1.05 * item.hPct &&
      Math.abs(item.xPct - prev.last.xPct) < 6 &&
      prev.line.text.length < 400 &&
      !groups.some((g) => g.column === 0 && g.last.yPct > prev.last.yPct)
    ) {
      prev.line = merge(prev.line, item);
      prev.last = item;
    } else groups.push({ line: item, last: item, column });
  }
  return groups
    .sort((a, b) => byPosition(a.line, b.line))
    .map(({ line, column }, i) => {
      const { text, ...box } = line;
      const words = Array.from(text.matchAll(/\S+/g), (m, j) => ({
        type: "word" as const,
        start: m.index,
        end: m.index + m[0].length,
        value: m[0],
        start_time: j * 320,
        end_time: (j + 1) * 320
      }));
      return {
        blockId: "local-" + i,
        kind: "body",
        column,
        rowIndex: i,
        text,
        box,
        words,
        label:
          (split === undefined || !column ? "Section" : column === 1 ? "Left" : "Right") + " · " + (i + 1),
        audioFilename: "",
        durationMs: 0
      };
    });
}

export function localOrder(blocks: PdfReadingBlock[], state: PdfWorkbenchPayload["savedState"]) {
  if (state.orderMode === "custom")
    return state.customBlockOrder.flatMap((id) => blocks.filter((b) => b.blockId === id));
  if (state.orderMode === "row") return blocks;
  const ordered: PdfReadingBlock[] = [];
  let columns: PdfReadingBlock[] = [];
  for (const block of blocks) {
    if (block.column) columns.push(block);
    else {
      ordered.push(...columns.sort((a, b) => a.column - b.column), block);
      columns = [];
    }
  }
  return [...ordered, ...columns.sort((a, b) => a.column - b.column)];
}

export function importedPage(name: string, lines: PdfLine[]): PdfWorkbenchPayload {
  const blocks = detectBlocks(lines);
  if (!blocks.length) throw new Error("No selectable text on page one. Choose a text PDF or use the sample.");
  return {
    title: name,
    pdfFilename: name,
    pdfUrl: "",
    documentId: "local",
    blocks,
    orderedBlocks: blocks,
    savedState: {
      documentId: "local",
      orderMode: "row",
      skipHeaderFooter: false,
      customBlockOrder: [],
      activeBlockId: blocks[0].blockId,
      activeWordIndex: 0,
      activeCharOffset: 0,
      updatedAt: ""
    }
  };
}
