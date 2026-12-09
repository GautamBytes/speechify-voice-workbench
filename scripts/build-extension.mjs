import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXT_SRC = path.join(REPO_ROOT, "src", "extension");
const EXT_DIST = path.join(REPO_ROOT, "dist", "extension");
const AUDIO_SRC = path.join(REPO_ROOT, "fixtures", "audio");

fs.rmSync(EXT_DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(EXT_DIST, "audio"), { recursive: true });

// 1. Copy Manifest V3 manifest.json and content.css
fs.copyFileSync(path.join(EXT_SRC, "manifest.json"), path.join(EXT_DIST, "manifest.json"));
fs.copyFileSync(path.join(EXT_SRC, "content.css"), path.join(EXT_DIST, "content.css"));

// 2. Bundle content.ts -> dist/extension/content.js (standalone IIFE with zero external deps)
await esbuild.build({
  entryPoints: [path.join(EXT_SRC, "content.ts")],
  bundle: true,
  format: "iife",
  target: ["chrome120"],
  outfile: path.join(EXT_DIST, "content.js"),
  sourcemap: false
});

// 3. Copy local dictation read-back audio WAVs into extension bundle for 100% offline playback
for (const file of fs.readdirSync(AUDIO_SRC)) {
  if (file.startsWith("dictation_") && file.endsWith(".wav")) {
    fs.copyFileSync(path.join(AUDIO_SRC, file), path.join(EXT_DIST, "audio", file));
  }
}

console.log(`Built loadable Chrome Manifest V3 extension at: ${EXT_DIST}`);
