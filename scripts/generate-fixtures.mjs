import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateFixturesDir, validateWavFile } from "./validate-fixtures.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

function hasMacSay() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("which", ["say"], { stdio: "ignore" });
    execFileSync("which", ["afconvert"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Pure-Node deterministic WAV fallback (16kHz 16-bit mono speech-cadence tone) if macOS `say` is unavailable or restricted */
function writeFallbackWav(outPath, text) {
  const sampleRate = 16000;
  const words = text.split(/\s+/).filter(Boolean);
  const durationSec = Math.max(0.8, words.length * 0.28);
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const wordPos = (t / durationSec) * words.length;
    const frac = wordPos - Math.floor(wordPos);
    const env = frac < 0.78 ? Math.sin((frac / 0.78) * Math.PI) : 0;
    const freq = 210 + (Math.floor(wordPos) % 4) * 32;
    const sample = Math.round(env * Math.sin(2 * Math.PI * freq * t) * 9000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.writeFileSync(outPath, buf);
}

/**
 * Generates a single WAV into the staging directory and validates it immediately.
 * If macOS `say` produces a zero-frame/invalid WAV (e.g. restricted sandbox audio daemon),
 * it rejects the zero-frame file and falls back to deterministic PCM (or throws if --strict-say).
 */
function generateLocalSpeechWav(stagingAudioDir, filename, spokenText, useSay, strictSay) {
  const outPath = path.join(stagingAudioDir, filename);
  if (useSay) {
    const tmpAiff = path.join(stagingAudioDir, `.tmp_${filename}.aiff`);
    try {
      execFileSync("say", ["-v", "Samantha", "-r", "190", "-o", tmpAiff, spokenText], {
        stdio: "ignore"
      });
      execFileSync(
        "afconvert",
        ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", tmpAiff, outPath],
        { stdio: "ignore" }
      );
      const info = validateWavFile(outPath);
      return { outPath, info, engineUsed: "macos_say" };
    } catch (err) {
      if (strictSay) {
        throw new Error(`macOS say failed validation for ${filename}: ${err.message}`);
      }
      writeFallbackWav(outPath, spokenText);
      const info = validateWavFile(outPath);
      return { outPath, info, engineUsed: "pcm_fallback" };
    } finally {
      try {
        fs.unlinkSync(tmpAiff);
      } catch {
        // ignore
      }
    }
  }
  writeFallbackWav(outPath, spokenText);
  const info = validateWavFile(outPath);
  return { outPath, info, engineUsed: "pcm_fallback" };
}

/**
 * Computes strictly monotonic, in-range word timestamps where every word has
 * end_time > start_time and word[last].end_time === baseTimeMs + durationMs.
 */
function buildWordMarks(text, baseCharOffset, baseTimeMs, durationMs) {
  const regex = /\S+/g;
  const matches = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    matches.push({ value: m[0], start: m.index, end: m.index + m[0].length });
  }
  if (matches.length === 0) {
    throw new Error(`Cannot build word marks for empty text.`);
  }
  if (!Number.isFinite(durationMs) || durationMs < matches.length) {
    throw new Error(`Invalid durationMs (${durationMs}) for ${matches.length} words.`);
  }

  const weights = matches.map((w) => Math.max(2, w.value.length));
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  const endBound = baseTimeMs + durationMs;

  const words = [];
  let cursorMs = baseTimeMs;
  for (let i = 0; i < matches.length; i++) {
    const w = matches[i];
    const remainingWords = matches.length - 1 - i;
    const maxAllowedEnd = endBound - remainingWords; // reserve at least 1ms per remaining word
    let endMs;
    if (i === matches.length - 1) {
      endMs = endBound;
    } else {
      const proportional = Math.max(1, Math.round((weights[i] / totalWeight) * durationMs));
      endMs = Math.min(maxAllowedEnd, cursorMs + proportional);
      if (endMs <= cursorMs) {
        endMs = Math.min(maxAllowedEnd, cursorMs + 1);
      }
    }
    words.push({
      type: "word",
      start: baseCharOffset + w.start,
      end: baseCharOffset + w.end,
      start_time: cursorMs,
      end_time: endMs,
      value: w.value
    });
    cursorMs = endMs;
  }
  return words;
}

// The checked-in starts come from offline token alignment, grouped by displayed word.
// Regenerated voices may be different, so never reuse timings on an unrecognized clip.
function alignClip(block, dir, alignments) {
  const reference = alignments[block.audioFilename];
  const hash = createHash("sha256").update(fs.readFileSync(path.join(dir, block.audioFilename))).digest("hex");
  if (reference?.sha256 !== hash || reference.startsMs.length !== block.words.length) {
    block.alignment = "estimated";
    return;
  }
  const base = block.startTimeMs ?? 0;
  block.alignment = "audio_dtw";
  block.words.forEach((word, i) => {
    word.start_time = base + reference.startsMs[i];
    word.end_time = base + (reference.startsMs[i + 1] ?? block.durationMs);
  });
}

/** Generate a real, valid, two-column synthetic PDF 1.4 file with positioned column geometry */
function generateTwoColumnStudyPdf(outPath) {
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

  const drawWrapped = (lines, x, startY, fontSize, leading, font = "F1") => {
    const ops = [];
    let y = startY;
    for (const line of lines) {
      ops.push(`BT /${font} ${fontSize} Tf ${x} ${y} Td (${esc(line)}) Tj ET`);
      y -= leading;
    }
    return ops.join("\n");
  };

  const streamContent = [
    // Subtle header rule & column gutter divider
    "0.84 0.87 0.92 RG 0.8 w",
    "48 732 m 564 732 l S",
    "306 664 m 306 325 l S",
    "48 82 m 564 82 l S",

    // Running header (skippable)
    "0.35 0.38 0.44 rg",
    drawWrapped(["Journal of Applied Literacy, Volume 14, Page 2."], 48, 748, 9.5, 12, "F1"),

    // Paper title
    "0.08 0.09 0.11 rg",
    drawWrapped(
      ["How audio supports reading comprehension"],
      48,
      701,
      20,
      18,
      "F2"
    ),
    "0.35 0.38 0.44 rg",
    drawWrapped(["RESEARCH BRIEF    /    DECEMBER 2026       +       Simulated data for demonstration only"], 48, 684, 9.5, 14, "F1"),

    // Column 1 (Left) — Block A
    "0.08 0.09 0.11 rg",
    drawWrapped(["1. STUDY COHORT & COMPREHENSION"], 48, 640, 10, 14, "F2"),
    drawWrapped(
      [
        "Audio-assisted reading helped adult",
        "learners (n = 412) maintain steady",
        "comprehension across long reports."
      ],
      48,
      618,
      11.5,
      18,
      "F1"
    ),

    // Column 1 (Left) — Block B
    drawWrapped(["2. COLUMN-AWARE NARRATION"], 48, 430, 10, 14, "F2"),
    drawWrapped(
      [
        "Column-aware narration kept each",
        "clinical finding intact without",
        "crossing the page gutter."
      ],
      48,
      408,
      11.5,
      18,
      "F1"
    ),

    // Column 2 (Right) — Block A
    drawWrapped(["3. SPEED & WORD HIGHLIGHTING"], 324, 640, 10, 14, "F2"),
    drawWrapped(
      [
        "Participants using synchronized word",
        "highlights finished dense handouts",
        "twenty-two percent faster."
      ],
      324,
      618,
      11.5,
      18,
      "F1"
    ),

    // Column 2 (Right) — Block B
    drawWrapped(["4. FATIGUE & SKIPPED CLUTTER"], 324, 430, 10, 14, "F2"),
    drawWrapped(
      [
        "Listeners also reported lower fatigue",
        "when headers and page numbers were",
        "skipped automatically."
      ],
      324,
      408,
      11.5,
      18,
      "F1"
    ),

    // A visual comparison of the illustrative result in section 3.
    "0.945 0.958 1 rg 46 157 520 148 re f",
    "0.12 0.16 0.36 rg",
    drawWrapped(["FIG. 1    /    RELATIVE READING SPEED"], 62, 281, 10, 12, "F2"),
    drawWrapped(["Audio only", "Audio + highlighting"], 62, 244, 11, 39),
    "0.65 0.70 0.98 rg 182 238 250 18 re f",
    "0.18 0.26 0.98 rg 182 199 305 18 re f",
    "0.12 0.16 0.36 rg",
    drawWrapped(["100"], 442, 243, 12, 12, "F2"),
    drawWrapped(["122"], 497, 204, 12, 12, "F2"),
    drawWrapped(["Index relative to audio alone. Illustrative figures only."], 62, 173, 9, 11),
    "0.18 0.26 0.98 rg",
    drawWrapped(["NOTES"], 48, 129, 9, 12, "F2"),
    "0.26 0.29 0.38 rg",
    drawWrapped(["1. Cohort size includes all four reading groups.     2. The comparison uses the same passages in each group."], 48, 110, 10, 12),
    "0.18 0.26 0.98 rg 48 738 64 2 re f",
    "0.18 0.26 0.98 rg 48 508 64 3 re f 324 508 64 3 re f",
    drawWrapped(["A    /    Study design"], 48, 488, 10, 13, "F2"),
    drawWrapped(["B    /    Reading outcomes"], 324, 488, 10, 13, "F2"),
    "0.25 0.28 0.35 rg",
    drawWrapped(["Four groups read the same two-column text."], 48, 471, 10, 13),
    drawWrapped(["The figure below compares reading speeds."], 324, 471, 10, 13),
    // Running footer (skippable)
    "0.35 0.38 0.44 rg",
    drawWrapped(
      ["Copyright 2026 Applied Literacy Press. Downloaded for personal study."],
      48,
      58,
      9.5,
      12,
      "F1"
    )
  ].join("\n");

  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj",
    `6 0 obj << /Length ${Buffer.byteLength(streamContent, "utf8")} >> stream\n${streamContent}\nendstream endobj`
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj + "\n";
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  fs.writeFileSync(outPath, pdf, "utf8");
}

function main() {
  const strictSay = process.argv.includes("--strict-say");
  const useSay = hasMacSay();

  // Stage all generated artifacts into a temporary directory first so existing valid fixtures
  // are NEVER clobbered if generation or validation fails in a restricted environment.
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "speechify-fixtures-stage-"));
  const stagingAudioDir = path.join(stagingRoot, "audio");
  const stagingPdfDir = path.join(stagingRoot, "pdfs");
  fs.mkdirSync(stagingAudioDir, { recursive: true });
  fs.mkdirSync(stagingPdfDir, { recursive: true });

  let usedFallback = false;

  try {
    console.log(
      `Generating local fixtures into staging dir (preferred engine: ${useSay ? "macOS say" : "PCM fallback"})...`
    );

    // 1. Streaming API Sandbox audio clips
    const streamDefs = [
      {
        sentenceId: "s1",
        audioFilename: "stream_s1.wav",
        text: "Voice streaming delivers audio and word timestamps together."
      },
      {
        sentenceId: "s2",
        audioFilename: "stream_s2.wav",
        text: "When a connection drops mid-sentence, naive retries repeat words."
      },
      {
        sentenceId: "s3",
        audioFilename: "stream_s3.wav",
        text: "Confirmed boundaries keep playback and final highlights aligned."
      }
    ];

    let charCursor = 0;
    let timeCursor = 0;
    const streamFixtures = [];
    for (const s of streamDefs) {
      const { info, engineUsed } = generateLocalSpeechWav(
        stagingAudioDir,
        s.audioFilename,
        s.text,
        useSay,
        strictSay
      );
      if (engineUsed !== "macos_say") usedFallback = true;
      const durationMs = info.durationMs;
      const words = buildWordMarks(s.text, charCursor, timeCursor, durationMs);
      streamFixtures.push({
        sentenceId: s.sentenceId,
        text: s.text,
        audioFilename: s.audioFilename,
        durationMs,
        startChar: charCursor,
        endChar: charCursor + s.text.length,
        startTimeMs: timeCursor,
        endTimeMs: timeCursor + durationMs,
        words
      });
      charCursor += s.text.length + 1;
      timeCursor += durationMs;
    }

    // 2. Two-Column PDF blocks + real spoken WAV per block (boxes aligned precisely to PDF MediaBox 612x792)
    const pdfBlockDefs = [
      {
        blockId: "blk_header",
        column: 0,
        rowIndex: 0,
        kind: "header",
        label: "Running Header (Skippable)",
        text: "Journal of Applied Literacy, Volume 14, Page 2.",
        audioFilename: "pdf_blk_header.wav",
        box: { xPct: 6.5, yPct: 3.4, wPct: 87, hPct: 4.0 }
      },
      {
        blockId: "blk_col1_a",
        column: 1,
        rowIndex: 1,
        kind: "body",
        label: "Left Column · Section 1",
        text: "Audio-assisted reading helped adult learners (n = 412) maintain steady comprehension across long reports.",
        hasProtectedInlineData: "(n = 412)",
        audioFilename: "pdf_blk_col1_a.wav",
        box: { xPct: 6.5, yPct: 15.6, wPct: 41.5, hPct: 15.6 }
      },
      {
        blockId: "blk_col2_a",
        column: 2,
        rowIndex: 1,
        kind: "body",
        label: "Right Column · Section 3",
        text: "Participants using synchronized word highlights finished dense handouts twenty-two percent faster.",
        audioFilename: "pdf_blk_col2_a.wav",
        box: { xPct: 51.8, yPct: 15.6, wPct: 41.5, hPct: 15.6 }
      },
      {
        blockId: "blk_col1_b",
        column: 1,
        rowIndex: 2,
        kind: "body",
        label: "Left Column · Section 2",
        text: "Column-aware narration kept each clinical finding intact without crossing the page gutter.",
        audioFilename: "pdf_blk_col1_b.wav",
        box: { xPct: 6.5, yPct: 42.1, wPct: 41.5, hPct: 15.6 }
      },
      {
        blockId: "blk_col2_b",
        column: 2,
        rowIndex: 2,
        kind: "body",
        label: "Right Column · Section 4",
        text: "Listeners also reported lower fatigue when headers and page numbers were skipped automatically.",
        audioFilename: "pdf_blk_col2_b.wav",
        box: { xPct: 51.8, yPct: 42.1, wPct: 41.5, hPct: 15.6 }
      },
      {
        blockId: "blk_footer",
        column: 0,
        rowIndex: 3,
        kind: "footer",
        label: "Running Footer (Skippable)",
        text: "Copyright 2026 Applied Literacy Press. Downloaded for personal study.",
        audioFilename: "pdf_blk_footer.wav",
        box: { xPct: 6.5, yPct: 90.4, wPct: 87, hPct: 4.2 }
      }
    ];

    const pdfBlocks = [];
    for (const b of pdfBlockDefs) {
      const { info, engineUsed } = generateLocalSpeechWav(
        stagingAudioDir,
        b.audioFilename,
        b.text,
        useSay,
        strictSay
      );
      if (engineUsed !== "macos_say") usedFallback = true;
      const durationMs = info.durationMs;
      pdfBlocks.push({
        ...b,
        durationMs,
        words: buildWordMarks(b.text, 0, 0, durationMs)
      });
    }

    generateTwoColumnStudyPdf(path.join(stagingPdfDir, "dyslexia_study_two_column.pdf"));

    // 3. Dictation Review short audio read-back clips
    const dictationAudioDefs = [
      {
        filename: "dictation_fast_path.wav",
        spokenText: "We can send the updated slides over by Friday afternoon."
      },
      {
        filename: "dictation_amount_raw.wav",
        spokenText:
          "Original dictation: Keep the fee at one thousand two hundred fifty dollars for the renewal."
      },
      {
        filename: "dictation_negation_raw.wav",
        spokenText: "Original dictation: Do not waive the renewal penalty on this contract."
      },
      {
        filename: "dictation_date_raw.wav",
        spokenText: "Original dictation: Move the launch to Thursday, June eighteenth."
      },
      {
        filename: "dictation_self_correction.wav",
        spokenText:
          "Spoken self-correction: Set the budget to four thousand, actually make that four thousand five hundred dollars."
      }
    ];

    for (const d of dictationAudioDefs) {
      const { engineUsed } = generateLocalSpeechWav(
        stagingAudioDir,
        d.filename,
        d.spokenText,
        useSay,
        strictSay
      );
      if (engineUsed !== "macos_say") usedFallback = true;
    }

    const alignments = JSON.parse(fs.readFileSync(path.join(__dirname, "word-alignment.json"), "utf8"));
    for (const block of [...streamFixtures, ...pdfBlocks]) alignClip(block, stagingAudioDir, alignments);
    const manifest = {
      generatedAt: "2026-12-09T00:00:00Z",
      audioEngine: usedFallback ? "deterministic_pcm_fallback" : "macos_say_local_16khz_wav",
      streamFixtures,
      pdfBlocks
    };

    fs.writeFileSync(
      path.join(stagingRoot, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8"
    );

    // STRICT VALIDATION BEFORE REPLACING BUNDLED FIXTURES
    const verified = validateFixturesDir(stagingRoot);

    // Promote validated staged fixtures into fixtures/
    fs.mkdirSync(path.join(FIXTURES_DIR, "audio"), { recursive: true });
    fs.mkdirSync(path.join(FIXTURES_DIR, "pdfs"), { recursive: true });

    for (const f of fs.readdirSync(stagingAudioDir)) {
      fs.copyFileSync(path.join(stagingAudioDir, f), path.join(FIXTURES_DIR, "audio", f));
    }
    for (const f of fs.readdirSync(stagingPdfDir)) {
      fs.copyFileSync(path.join(stagingPdfDir, f), path.join(FIXTURES_DIR, "pdfs", f));
    }
    fs.copyFileSync(
      path.join(stagingRoot, "manifest.json"),
      path.join(FIXTURES_DIR, "manifest.json")
    );

    console.log(
      `Fixtures regenerated & validated cleanly: ${verified.validatedWavCount} WAVs (${verified.audioEngine}), ${verified.streamCount} stream clips, ${verified.pdfBlockCount} PDF clips + 2-column PDF.`
    );
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

if (process.argv.includes("--pdf-only")) {
  generateTwoColumnStudyPdf(path.join(FIXTURES_DIR, "pdfs", "dyslexia_study_two_column.pdf"));
} else {
  main();
}
