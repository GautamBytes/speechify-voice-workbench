import type { PdfLine } from "./pdfLayout";

export type RenderedPdfWordBox = PdfLine;
export interface RenderedPdfResult {
  pageWidthPt: number;
  pageHeightPt: number;
  byteLength: number;
  wordBoxes: RenderedPdfWordBox[];
  lines: PdfLine[];
  pages: number;
  surface: HTMLCanvasElement;
}

export async function renderLocalPdf(source: string | File): Promise<RenderedPdfResult> {
  if (typeof source !== "string" && source.size > 15 * 1024 * 1024)
    throw new Error("Choose a PDF smaller than 15 MB.");
  const [{ getDocument, GlobalWorkerOptions, Util }, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url")
  ]);
  GlobalWorkerOptions.workerSrc = worker.default;
  const bytes =
    typeof source === "string" ? await (await fetch(source)).arrayBuffer() : await source.arrayBuffer();
  const byteLength = bytes.byteLength;
  const loading = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    useWasm: false,
    useWorkerFetch: false,
    maxImageSize: 16_000_000
  });
  try {
    const pdf = await loading.promise;
    const page = await pdf.getPage(1);
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 1800 / Math.max(width, height) });
    const surface = document.createElement("canvas");
    surface.width = Math.ceil(viewport.width);
    surface.height = Math.ceil(viewport.height);
    const content = await page.getTextContent();
    if (content.items.length > 6000) throw new Error("This page is too complex. Try a simpler text PDF.");
    const ctx = surface.getContext("2d")!;
    const lines: PdfLine[] = [],
      wordBoxes: PdfLine[] = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim() || !item.width || !item.height) continue;
      const tx = Util.transform(viewport.transform, item.transform);
      const style = content.styles[item.fontName];
      const xPct = (100 * tx[4]) / viewport.width;
      const hPct = (100 * item.height) / height;
      const yPct = (100 * tx[5]) / viewport.height - hPct * (style?.ascent ?? 0.84);
      const wPct = (100 * item.width) / width;
      ctx.font = "24px " + (style?.fontFamily || "sans-serif");
      const widthScale = wPct / Math.max(ctx.measureText(item.str).width, 1);
      lines.push({ text: item.str.trim(), xPct, yPct, wPct, hPct });
      for (const token of item.str.matchAll(/\S+/g)) {
        const text = token[0];
        if (wordBoxes.length >= 1800)
          throw new Error("Choose a PDF with fewer than 1,800 words on its first page.");
        wordBoxes.push({
          text,
          xPct: xPct + ctx.measureText(item.str.slice(0, token.index)).width * widthScale,
          yPct,
          wPct: ctx.measureText(text).width * widthScale,
          hPct
        });
      }
    }
    await page.render({ canvas: surface, viewport }).promise;
    return {
      pageWidthPt: width,
      pageHeightPt: height,
      byteLength,
      wordBoxes,
      lines,
      pages: pdf.numPages,
      surface
    };
  } finally {
    await loading.destroy();
  }
}
