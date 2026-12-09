export interface RenderedPdfWordBox {
  text: string;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  pdfX: number;
  pdfY: number;
}

export interface RenderedPdfResult {
  pageWidthPt: number;
  pageHeightPt: number;
  byteLength: number;
  wordBoxes: RenderedPdfWordBox[];
}

function unescapePdfString(raw: string): string {
  return raw.replace(/\\([()\\])/g, "$1");
}

/**
 * Fetches the actual local PDF binary from `pdfUrl`, parses its `/MediaBox` and page
 * content stream, renders the PDF drawing and text operators directly onto `canvas`
 * at 2x HiDPI resolution, and returns normalized word bounding boxes aligned to the
 * rendered PDF text.
 */
export async function renderLocalPdfToCanvas(
  pdfUrl: string,
  canvas: HTMLCanvasElement
): Promise<RenderedPdfResult> {
  const res = await fetch(pdfUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch PDF (${res.status}) from ${pdfUrl}`);
  }
  const buf = await res.arrayBuffer();
  const rawText = new TextDecoder("latin1").decode(buf);
  if (!rawText.startsWith("%PDF-")) {
    throw new Error(`Invalid PDF payload received from ${pdfUrl}`);
  }

  const mediaBoxMatch = rawText.match(
    /\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/
  );
  const pageWidthPt = mediaBoxMatch ? Number(mediaBoxMatch[3]) : 612;
  const pageHeightPt = mediaBoxMatch ? Number(mediaBoxMatch[4]) : 792;

  const streamMatch = rawText.match(/stream\r?\n([\s\S]*?)\r?\nendstream/);
  if (!streamMatch) {
    throw new Error("Could not locate PDF page content stream.");
  }
  const streamContent = streamMatch[1];

  const scale = 2; // crisp 2x HiDPI rendering (1224 x 1584 px for Letter)
  canvas.width = Math.round(pageWidthPt * scale);
  canvas.height = Math.round(pageHeightPt * scale);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable.");
  }

  ctx.save();
  ctx.scale(scale, scale);

  // Paper background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pageWidthPt, pageHeightPt);

  let strokeColor = "rgb(0, 0, 0)";
  let fillColor = "rgb(0, 0, 0)";
  let lineWidth = 1;
  const wordBoxes: RenderedPdfWordBox[] = [];

  const toRgb = (r: number, g: number, b: number) =>
    `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;

  const lines = streamContent.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Stroke color + optional line width: `0.84 0.87 0.92 RG 0.8 w`
    const rgStrokeMatch = line.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+RG/);
    if (rgStrokeMatch) {
      strokeColor = toRgb(
        Number(rgStrokeMatch[1]),
        Number(rgStrokeMatch[2]),
        Number(rgStrokeMatch[3])
      );
    }
    const widthMatch = line.match(/([\d.]+)\s+w\b/);
    if (widthMatch) {
      lineWidth = Number(widthMatch[1]);
    }

    // Fill color: `0.08 0.09 0.11 rg`
    const rgFillMatch = line.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg\b/);
    if (rgFillMatch) {
      fillColor = toRgb(
        Number(rgFillMatch[1]),
        Number(rgFillMatch[2]),
        Number(rgFillMatch[3])
      );
    }

    // Line segment: `x1 y1 m x2 y2 l S`
    const segMatch = line.match(
      /^([\d.]+)\s+([\d.]+)\s+m\s+([\d.]+)\s+([\d.]+)\s+l\s+S$/
    );
    if (segMatch) {
      const x1 = Number(segMatch[1]);
      const y1 = pageHeightPt - Number(segMatch[2]);
      const x2 = Number(segMatch[3]);
      const y2 = pageHeightPt - Number(segMatch[4]);
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      continue;
    }

    // Text operator: `BT /F1 11.5 Tf 48 618 Td (text...) Tj ET`
    const textMatch = line.match(
      /^BT\s+\/(F\d+)\s+([\d.]+)\s+Tf\s+([\d.]+)\s+([\d.]+)\s+Td\s+\((.*)\)\s+Tj\s+ET$/
    );
    if (textMatch) {
      const fontKey = textMatch[1];
      const fontSize = Number(textMatch[2]);
      const pdfX = Number(textMatch[3]);
      const pdfY = Number(textMatch[4]);
      const text = unescapePdfString(textMatch[5]);

      const weight = fontKey === "F2" ? "700" : "400";
      ctx.font = `${weight} ${fontSize}px Helvetica, Arial, sans-serif`;
      ctx.fillStyle = fillColor;
      ctx.textBaseline = "alphabetic";

      const canvasY = pageHeightPt - pdfY;
      ctx.fillText(text, pdfX, canvasY);

      // Measure each token on this rendered PDF line for pixel-accurate interactive word highlights
      const tokenRe = /\S+/g;
      let tok: RegExpExecArray | null;
      while ((tok = tokenRe.exec(text)) !== null) {
        const prefixWidth = ctx.measureText(text.slice(0, tok.index)).width;
        const tokWidth = ctx.measureText(tok[0]).width;
        const wordX = pdfX + prefixWidth;
        const topY = canvasY - fontSize * 0.88;
        const boxH = fontSize * 1.24;

        wordBoxes.push({
          text: tok[0],
          pdfX: wordX,
          pdfY,
          xPct: ((wordX - 1.5) / pageWidthPt) * 100,
          yPct: (topY / pageHeightPt) * 100,
          wPct: ((tokWidth + 3) / pageWidthPt) * 100,
          hPct: (boxH / pageHeightPt) * 100
        });
      }
    }
  }

  ctx.restore();

  return {
    pageWidthPt,
    pageHeightPt,
    byteLength: buf.byteLength,
    wordBoxes
  };
}
