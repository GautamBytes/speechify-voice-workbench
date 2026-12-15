import { expect, it } from "vitest";
import { importedPage, localOrder } from "../src/client/pdfLayout";

const line = (text: string, xPct: number, yPct: number, wPct = 38) => ({ text, xPct, yPct, hPct: 2, wPct });
it("reads across full-width headings and down each column before the next", () => {
  const page = importedPage("study.pdf", [
    line("Title", 5, 5, 85),
    line("C", 55, 12),
    line("D", 55, 42),
    line("A", 6, 12),
    line("B", 6, 42),
    line("End", 5, 94, 80)
  ]);
  expect(page.blocks.map((b) => b.text)).toEqual(["Title", "A", "C", "B", "D", "End"]);
  expect(localOrder(page.blocks, { ...page.savedState, orderMode: "column" }).map((b) => b.text)).toEqual([
    "Title",
    "A",
    "B",
    "C",
    "D",
    "End"
  ]);
});
it("merges adjacent lines on one-column pages and retains word offsets", () => {
  const page = importedPage("study.pdf", [
    line("One", 5, 5, 80),
    line("Two", 5, 8, 70),
    line("Three", 5, 25, 76)
  ]);
  expect(page.blocks.map((b) => b.text)).toEqual(["One Two", "Three"]);
  expect(page.blocks[0].words[1].start).toBe(4);
});
it("rejects a scanned first page without extractable text", () => {
  expect(() => importedPage("scan.pdf", [])).toThrow("No selectable text");
});
