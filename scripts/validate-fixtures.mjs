import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

const EXPECTED_DICTATION_WAVS = [
  "dictation_fast_path.wav",
  "dictation_amount_raw.wav",
  "dictation_negation_raw.wav",
  "dictation_date_raw.wav",
  "dictation_self_correction.wav"
];

/**
 * Strictly validates a PCM WAV buffer: checks RIFF/WAVE headers, fmt chunk,
 * non-zero data chunk, non-zero frame count, and positive duration.
 */
export function validateWavBuffer(buf, label = "audio.wav") {
  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    throw new Error(`Invalid WAV (${label}): file too small (${buf?.length ?? 0} bytes).`);
  }
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Invalid WAV (${label}): missing RIFF/WAVE header.`);
  }

  let offset = 12;
  let fmt = null;
  let dataSize = null;
  let dataOffset = null;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;

    if (chunkStart + chunkSize > buf.length) {
      throw new Error(
        `Invalid WAV (${label}): chunk "${chunkId}" truncated (size=${chunkSize}, remaining=${buf.length - chunkStart}).`
      );
    }

    if (chunkId === "fmt ") {
      if (chunkSize < 16) {
        throw new Error(`Invalid WAV (${label}): fmt chunk too small (${chunkSize}).`);
      }
      fmt = {
        audioFormat: buf.readUInt16LE(chunkStart),
        numChannels: buf.readUInt16LE(chunkStart + 2),
        sampleRate: buf.readUInt32LE(chunkStart + 4),
        byteRate: buf.readUInt32LE(chunkStart + 8),
        blockAlign: buf.readUInt16LE(chunkStart + 12),
        bitsPerSample: buf.readUInt16LE(chunkStart + 14)
      };
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      dataOffset = chunkStart;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary)
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (!fmt) {
    throw new Error(`Invalid WAV (${label}): missing fmt chunk.`);
  }
  if (fmt.sampleRate < 8000 || fmt.numChannels < 1 || fmt.blockAlign < 1 || fmt.byteRate < 1) {
    throw new Error(`Invalid WAV (${label}): invalid fmt parameters (${JSON.stringify(fmt)}).`);
  }
  if (dataSize === null || dataOffset === null) {
    throw new Error(`Invalid WAV (${label}): missing data chunk.`);
  }

  const frameCount = Math.floor(dataSize / fmt.blockAlign);
  if (dataSize <= 0 || frameCount <= 0) {
    throw new Error(
      `Invalid WAV (${label}): zero-frame audio rejected (dataSize=${dataSize}, frames=${frameCount}).`
    );
  }

  const durationMs = Math.round((dataSize / fmt.byteRate) * 1000);
  if (!Number.isFinite(durationMs) || durationMs < 200) {
    throw new Error(
      `Invalid WAV (${label}): duration too short (${durationMs}ms, frames=${frameCount}).`
    );
  }

  return {
    sampleRate: fmt.sampleRate,
    numChannels: fmt.numChannels,
    bitsPerSample: fmt.bitsPerSample,
    dataSize,
    frameCount,
    durationMs
  };
}

export function validateWavFile(wavPath) {
  if (!fs.existsSync(wavPath)) {
    throw new Error(`Missing WAV fixture: ${wavPath}`);
  }
  const buf = fs.readFileSync(wavPath);
  return validateWavBuffer(buf, path.basename(wavPath));
}

export function validateWordTimestamps(words, expectedStartMs, expectedEndMs, label) {
  if (!Array.isArray(words) || words.length === 0) {
    throw new Error(`Invalid timestamps (${label}): word marks array is empty.`);
  }
  if (!Number.isFinite(expectedStartMs) || !Number.isFinite(expectedEndMs) || expectedEndMs <= expectedStartMs) {
    throw new Error(
      `Invalid range (${label}): expectedStartMs=${expectedStartMs}, expectedEndMs=${expectedEndMs}.`
    );
  }

  let prevEnd = expectedStartMs;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (
      typeof w.start_time !== "number" ||
      typeof w.end_time !== "number" ||
      !Number.isFinite(w.start_time) ||
      !Number.isFinite(w.end_time)
    ) {
      throw new Error(`Invalid timestamp (${label}[${i}] "${w.value}"): non-finite time.`);
    }
    if (w.start_time < expectedStartMs || w.end_time > expectedEndMs) {
      throw new Error(
        `Invalid timestamp (${label}[${i}] "${w.value}"): [${w.start_time}, ${w.end_time}] outside [${expectedStartMs}, ${expectedEndMs}].`
      );
    }
    if (w.end_time <= w.start_time) {
      throw new Error(
        `Invalid timestamp (${label}[${i}] "${w.value}"): end_time (${w.end_time}) <= start_time (${w.start_time}).`
      );
    }
    if (w.start_time < prevEnd) {
      throw new Error(
        `Invalid timestamp (${label}[${i}] "${w.value}"): start_time (${w.start_time}) overlaps previous end (${prevEnd}).`
      );
    }
    prevEnd = w.end_time;
  }
}

export function validateFixturesDir(fixturesDir = path.join(REPO_ROOT, "fixtures")) {
  const manifestPath = path.join(fixturesDir, "manifest.json");
  const audioDir = path.join(fixturesDir, "audio");
  const pdfPath = path.join(fixturesDir, "pdfs", "dyslexia_study_two_column.pdf");

  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing fixture manifest: ${manifestPath}`);
  }
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`Missing synthetic PDF fixture: ${pdfPath}`);
  }
  const pdfBytes = fs.readFileSync(pdfPath);
  if (pdfBytes.length < 200 || pdfBytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error(`Invalid synthetic PDF fixture: ${pdfPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(manifest.streamFixtures) || manifest.streamFixtures.length !== 3) {
    throw new Error("Manifest streamFixtures must contain exactly 3 sentences.");
  }
  if (!Array.isArray(manifest.pdfBlocks) || manifest.pdfBlocks.length !== 6) {
    throw new Error("Manifest pdfBlocks must contain exactly 6 blocks.");
  }

  let expectedTimeCursor = 0;
  let validatedWavCount = 0;

  for (const s of manifest.streamFixtures) {
    const wavInfo = validateWavFile(path.join(audioDir, s.audioFilename));
    validatedWavCount += 1;
    if (!Number.isFinite(s.durationMs) || s.durationMs <= 0) {
      throw new Error(`Invalid stream fixture durationMs for ${s.sentenceId}: ${s.durationMs}`);
    }
    if (Math.abs(wavInfo.durationMs - s.durationMs) > 25) {
      throw new Error(
        `Duration mismatch for ${s.audioFilename}: manifest=${s.durationMs}ms vs WAV=${wavInfo.durationMs}ms.`
      );
    }
    if (s.startTimeMs !== expectedTimeCursor || s.endTimeMs !== expectedTimeCursor + s.durationMs) {
      throw new Error(
        `Stream sentence ${s.sentenceId} time bounds [${s.startTimeMs}, ${s.endTimeMs}] do not match expected [${expectedTimeCursor}, ${expectedTimeCursor + s.durationMs}].`
      );
    }
    validateWordTimestamps(s.words, s.startTimeMs, s.endTimeMs, `stream:${s.sentenceId}`);
    expectedTimeCursor = s.endTimeMs;
  }

  for (const b of manifest.pdfBlocks) {
    const wavInfo = validateWavFile(path.join(audioDir, b.audioFilename));
    validatedWavCount += 1;
    if (!Number.isFinite(b.durationMs) || b.durationMs <= 0) {
      throw new Error(`Invalid PDF block durationMs for ${b.blockId}: ${b.durationMs}`);
    }
    if (Math.abs(wavInfo.durationMs - b.durationMs) > 25) {
      throw new Error(
        `Duration mismatch for ${b.audioFilename}: manifest=${b.durationMs}ms vs WAV=${wavInfo.durationMs}ms.`
      );
    }
    validateWordTimestamps(b.words, 0, b.durationMs, `pdf:${b.blockId}`);
  }

  for (const fname of EXPECTED_DICTATION_WAVS) {
    validateWavFile(path.join(audioDir, fname));
    validatedWavCount += 1;
  }

  return {
    validatedWavCount,
    streamCount: manifest.streamFixtures.length,
    pdfBlockCount: manifest.pdfBlocks.length,
    audioEngine: manifest.audioEngine
  };
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = validateFixturesDir();
  console.log(
    `Validated fixtures cleanly: ${result.validatedWavCount} non-empty WAVs (${result.audioEngine}), ${result.streamCount} stream sentences, ${result.pdfBlockCount} PDF blocks + valid 2-column PDF.`
  );
}
