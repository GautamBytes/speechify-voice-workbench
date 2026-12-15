import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(REPO_ROOT, "dist", "extension");
const SCREENSHOTS_DIR = path.join(REPO_ROOT, "docs", "screenshots");

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  path.join(
    os.homedir(),
    "Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
  ),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium"
].filter(Boolean);

function findChromeBinary() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chrome/Chromium binary found. Tried: ${CHROME_CANDIDATES.join(", ")}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

/**
 * Compares two PDF listening anchors (blockId, wordIndex) along the repaired reading order.
 * Returns < 0 if `a` is earlier than `b` (backward jump), 0 if equal, > 0 if `a` is later.
 */
function compareReadingAnchors(orderedBlockIds, a, b) {
  const blockPosA = orderedBlockIds.indexOf(a.blockId);
  const blockPosB = orderedBlockIds.indexOf(b.blockId);
  if (blockPosA === -1) {
    throw new Error(
      `Anchor block "${a.blockId}" is not in repaired reading order [${orderedBlockIds.join(" -> ")}]`
    );
  }
  if (blockPosB === -1) {
    throw new Error(
      `Anchor block "${b.blockId}" is not in repaired reading order [${orderedBlockIds.join(" -> ")}]`
    );
  }
  if (blockPosA !== blockPosB) {
    return blockPosA - blockPosB;
  }
  return a.wordIndex - b.wordIndex;
}

function assertRestoredReadingAnchor({
  orderedBlockIds,
  startAnchor,
  savedBeforeReload,
  restoredAnchor,
  restoredBlockLabel,
  visibleBanner,
  activeWordTestIds,
  anchoredBlockTestIds,
  requireExactMatch = false
}) {
  assert(
    compareReadingAnchors(orderedBlockIds, savedBeforeReload, startAnchor) > 0,
    `Playback did not advance past start anchor ${startAnchor.blockId}#${startAnchor.wordIndex} before reload (saved=${savedBeforeReload.blockId}#${savedBeforeReload.wordIndex})`
  );

  const cmp = compareReadingAnchors(orderedBlockIds, restoredAnchor, savedBeforeReload);
  assert(
    cmp >= 0,
    `Backward jump on reload: restored ${restoredAnchor.blockId}#${restoredAnchor.wordIndex} precedes saved ${savedBeforeReload.blockId}#${savedBeforeReload.wordIndex} in repaired order [${orderedBlockIds.join(" -> ")}]`
  );

  if (requireExactMatch) {
    assert(
      cmp === 0,
      `Restored anchor ${restoredAnchor.blockId}#${restoredAnchor.wordIndex} did not match exact saved anchor ${savedBeforeReload.blockId}#${savedBeforeReload.wordIndex}`
    );
  }

  const expectedWordNum = restoredAnchor.wordIndex + 1;
  assert(
    visibleBanner.includes(restoredBlockLabel) && visibleBanner.includes(`word #${expectedWordNum}`),
    `Visible anchor banner "${visibleBanner}" does not match restored anchor (${restoredBlockLabel} · word #${expectedWordNum})`
  );

  const expectedWordTestId = `pdf-word-${restoredAnchor.blockId}-${restoredAnchor.wordIndex}`;
  assert(
    activeWordTestIds.length === 1 && activeWordTestIds[0] === expectedWordTestId,
    `Visible active word highlight mismatch: expected [${expectedWordTestId}], got [${activeWordTestIds.join(", ")}]`
  );

  const expectedBlockTestId = `pdf-block-${restoredAnchor.blockId}`;
  assert(
    anchoredBlockTestIds.length === 1 && anchoredBlockTestIds[0] === expectedBlockTestId,
    `Visible anchored block highlight mismatch: expected [${expectedBlockTestId}], got [${anchoredBlockTestIds.join(", ")}]`
  );
}

function verifyBackwardJumpGuardSelfCheck() {
  const order = ["blk_col1_a", "blk_col1_b", "blk_col2_a", "blk_col2_b"];

  // Valid section-boundary progression: blk_col1_a#0 -> blk_col2_a#0 ("Right Column · Section 3 · word #1")
  assertRestoredReadingAnchor({
    orderedBlockIds: order,
    startAnchor: { blockId: "blk_col1_a", wordIndex: 0 },
    savedBeforeReload: { blockId: "blk_col2_a", wordIndex: 0 },
    restoredAnchor: { blockId: "blk_col2_a", wordIndex: 0 },
    restoredBlockLabel: "Right Column · Section 3",
    visibleBanner: "Right Column · Section 3 · word #1 (“Participants”)",
    activeWordTestIds: ["pdf-word-blk_col2_a-0"],
    anchoredBlockTestIds: ["pdf-block-blk_col2_a"],
    requireExactMatch: true
  });

  // Real backward jump within a block MUST throw
  let caughtIntraBlock = false;
  try {
    assertRestoredReadingAnchor({
      orderedBlockIds: order,
      startAnchor: { blockId: "blk_col1_a", wordIndex: 0 },
      savedBeforeReload: { blockId: "blk_col1_a", wordIndex: 3 },
      restoredAnchor: { blockId: "blk_col1_a", wordIndex: 0 },
      restoredBlockLabel: "Left Column · Section 1",
      visibleBanner: "Left Column · Section 1 · word #1 (“In”)",
      activeWordTestIds: ["pdf-word-blk_col1_a-0"],
      anchoredBlockTestIds: ["pdf-block-blk_col1_a"]
    });
  } catch (err) {
    caughtIntraBlock = String(err).includes("Backward jump on reload");
  }
  assert(caughtIntraBlock, "assertRestoredReadingAnchor failed to reject intra-block backward jump");

  // Real backward jump across sections MUST throw (even if restored wordIndex is numerically larger!)
  let caughtCrossBlock = false;
  try {
    assertRestoredReadingAnchor({
      orderedBlockIds: order,
      startAnchor: { blockId: "blk_col1_a", wordIndex: 0 },
      savedBeforeReload: { blockId: "blk_col2_a", wordIndex: 0 },
      restoredAnchor: { blockId: "blk_col1_b", wordIndex: 5 },
      restoredBlockLabel: "Left Column · Section 2",
      visibleBanner: "Left Column · Section 2 · word #6 (“sample”)",
      activeWordTestIds: ["pdf-word-blk_col1_b-5"],
      anchoredBlockTestIds: ["pdf-block-blk_col1_b"]
    });
  } catch (err) {
    caughtCrossBlock = String(err).includes("Backward jump on reload");
  }
  assert(caughtCrossBlock, "assertRestoredReadingAnchor failed to reject cross-section backward jump");
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = [];

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.eventListeners) fn(msg);
      }
    });
  }

  onEvent(fn) {
    this.eventListeners.push(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

async function launchChromeWithExtension() {
  const chromeBin = findChromeBinary();
  assert(
    fs.existsSync(path.join(EXT_DIST, "manifest.json")),
    `Extension build missing at ${EXT_DIST}. Run "npm run build" first.`
  );

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "speechify-chrome-mv3-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--use-mock-keychain",
      "--password-store=basic",
      "--no-first-run",
      "--no-default-browser-check",
      `--disable-extensions-except=${EXT_DIST}`,
      `--load-extension=${EXT_DIST}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1440,900",
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for DevTools WebSocket.\n${stderr}`));
    }, 15000);

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });

    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}).\n${stderr}`));
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  return { proc, ws, cdp: new CdpClient(ws), userDataDir };
}

async function startLocalServer(port, dbPath) {
  const serverEntry = path.join(REPO_ROOT, "dist", "server", "server", "index.js");
  assert(fs.existsSync(serverEntry), `Built server missing at ${serverEntry}. Run "npm run build".`);

  const proc = spawn(process.execPath, [serverEntry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      SPEECHIFY_WORKBENCH_DB: dbPath
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  await new Promise((resolve, reject) => {
    let logs = "";
    const timer = setTimeout(() => reject(new Error(`Server start timeout:\n${logs}`)), 10000);
    proc.stdout.on("data", (chunk) => {
      logs += chunk.toString("utf8");
      if (logs.includes(`http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (chunk) => {
      logs += chunk.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}):\n${logs}`));
    });
  });

  return proc;
}

async function main() {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "speechify-browser-verify-"));
  const dbPath = path.join(tmpDir, "verify.sqlite");
  const port = Number(process.env.VERIFY_PORT ?? 4429);
  const baseUrl = `http://127.0.0.1:${port}`;

  const serverProc = await startLocalServer(port, dbPath);
  const { proc: chromeProc, ws, cdp, userDataDir } = await launchChromeWithExtension();

  const observedUrls = [];
  const consoleErrors = [];

  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

    const evalJs = async (expression) => {
      const res = await cdp.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId
      );
      if (res.exceptionDetails) {
        throw new Error(`Browser JS exception: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };

    const waitFor = async (predicateExpr, timeoutMs = 15000, label = predicateExpr, pollMs = 100) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const val = await evalJs(predicateExpr);
        if (val) return val;
        await sleep(pollMs);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const setViewport = async (width, height) => {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 2, mobile: width <= 430 },
        sessionId
      );
      await sleep(160);
    };

    const pressKey = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
      const text = key === "Enter" ? "\r" : "";
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type: "rawKeyDown", key, code, windowsVirtualKeyCode, modifiers, text, unmodifiedText: text },
        sessionId
      );
      if (text) {
        await cdp.send(
          "Input.dispatchKeyEvent",
          { type: "char", key, code, windowsVirtualKeyCode, modifiers, text, unmodifiedText: text },
          sessionId
        );
      }
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers },
        sessionId
      );
      await sleep(140);
    };

    const captureScreenshot = async (filename) => {
      const { data } = await cdp.send(
        "Page.captureScreenshot",
        { format: "png", fromSurface: true },
        sessionId
      );
      const outPath = path.join(SCREENSHOTS_DIR, filename);
      fs.writeFileSync(outPath, Buffer.from(data, "base64"));
      return outPath;
    };

    cdp.onEvent((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Network.requestWillBeSent") {
        const url = msg.params?.request?.url;
        if (url) observedUrls.push(url);
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push(JSON.stringify(msg.params.args));
      }
    });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await setViewport(1440, 900);

    await cdp.send("Page.navigate", { url: baseUrl }, sessionId);
    await waitFor(
      `Boolean(document.querySelector('[data-testid="run-stream-test"]') && !document.querySelector('[data-testid="run-stream-test"]').disabled)`,
      10000,
      "app initial mount"
    );

    // =========================================================================
    // DEMO 1: Streaming API Sandbox (all scenarios + forced decode failure + above-the-fold)
    // =========================================================================
    const runStreamCase = async (scenario, clientMode) => {
      await evalJs(`{
        document.querySelector('[data-testid="speed-4x"]').click();
        document.querySelector('[data-testid="scenario-${scenario}"]').click();
        document.querySelector('[data-testid="client-${clientMode}"]').click();
      }`);
      await sleep(80);
      const prevRunCount = await evalJs(
        `fetch('/api/stream/runs').then(r => r.json()).then(d => d.runs.length)`
      );
      await evalJs(`document.querySelector('[data-testid="run-stream-test"]').click()`);
      await waitFor(
        `fetch('/api/stream/runs').then(r => r.json()).then(d => d.runs.length > ${prevRunCount})`,
        15000,
        `stream run completion (${scenario}/${clientMode})`
      );
      await sleep(150);
      return await evalJs(`({
        verdict: document.querySelector('[data-testid="stream-verdict-banner"]')?.textContent?.trim() || '',
        playbackCheck: document.querySelector('[data-testid="playback-check-detail"]')?.textContent?.trim() || '',
        timestampCheck: document.querySelector('[data-testid="timestamp-check-detail"]')?.textContent?.trim() || '',
        observedOrder: document.querySelector('[data-testid="observed-sentence-order"]')?.textContent?.trim() || '',
        confirmedChunk: document.querySelector('[data-testid="confirmed-chunk-index"]')?.textContent?.trim() || '',
        finalWord: document.querySelector('[data-testid="observed-final-word"]')?.textContent?.trim() || '',
        missedWords: Array.from(document.querySelectorAll('.missed-word')).map(e => e.textContent?.trim()),
        techOpen: Boolean(document.querySelector('[data-testid="stream-technical-details"]')?.open),
        stageBottom: Math.round(document.querySelector('[data-testid="stream-reader-stage"]')?.getBoundingClientRect().bottom || 9999)
      })`);
    };

    // Forced audio decode failure regression
    await evalJs(`{
      window.__origDecodeAudioData = AudioContext.prototype.decodeAudioData;
      AudioContext.prototype.decodeAudioData = function() {
        return Promise.reject(new DOMException("Forced audio decode failure", "EncodingError"));
      };
    }`);
    const sDecodeFail = await runStreamCase("normal", "corrected");
    await evalJs(`{
      AudioContext.prototype.decodeAudioData = window.__origDecodeAudioData;
      delete window.__origDecodeAudioData;
    }`);
    assert(!sDecodeFail.verdict.includes("VERIFIED PASS") && sDecodeFail.verdict.includes("FAIL"), `Decode fail should FAIL: ${sDecodeFail.verdict}`);
    assert(sDecodeFail.playbackCheck.includes("FAIL") && sDecodeFail.playbackCheck.includes("Audio decode failed"), `Playback error missing: ${sDecodeFail.playbackCheck}`);
    assert(sDecodeFail.observedOrder === "—", `Decode fail must count 0 played: ${sDecodeFail.observedOrder}`);
    assert(sDecodeFail.confirmedChunk === "-1", `Decode fail must keep confirmedChunk=-1: ${sDecodeFail.confirmedChunk}`);

    // Normal stream
    const sNormal = await runStreamCase("normal", "corrected");
    assert(sNormal.observedOrder === "s1 → s2 → s3", `Normal order mismatch: ${sNormal.observedOrder}`);
    assert(sNormal.confirmedChunk === "2", `Normal confirmedChunk mismatch: ${sNormal.confirmedChunk}`);
    assert(sNormal.finalWord === "aligned.", `Normal final word mismatch: ${sNormal.finalWord}`);
    assert(sNormal.verdict.includes("VERIFIED PASS"), `Normal verdict not PASS: ${sNormal.verdict}`);
    assert(!sNormal.techOpen, "Technical details should stay collapsed by default");
    assert(sNormal.stageBottom <= 900, `Streaming transcript should fit above fold at 1440x900, got bottom=${sNormal.stageBottom}`);

    // Mid-stream disconnect (broken repeats s2 vs corrected plays once)
    const sDiscBroken = await runStreamCase("mid_stream_disconnect", "broken");
    assert(sDiscBroken.observedOrder === "s1 → s2 → s2 → s3", `Broken disconnect should repeat s2: ${sDiscBroken.observedOrder}`);
    assert(sDiscBroken.verdict.includes("FAIL") && sDiscBroken.verdict.includes("repeated"), `Broken disconnect summary unclear: ${sDiscBroken.verdict}`);

    const sDiscFixed = await runStreamCase("mid_stream_disconnect", "corrected");
    assert(sDiscFixed.observedOrder === "s1 → s2 → s3", `Corrected disconnect should play once: ${sDiscFixed.observedOrder}`);
    assert(sDiscFixed.verdict.includes("VERIFIED PASS"), `Corrected disconnect should PASS: ${sDiscFixed.verdict}`);

    // Marks-only final chunk (broken drops aligned. vs corrected highlights aligned.)
    const sMarksBroken = await runStreamCase("marks_only_final_chunk", "broken");
    assert(sMarksBroken.finalWord !== "aligned." && sMarksBroken.missedWords.includes("aligned."), `Broken marks-only should drop aligned.`);
    assert(sMarksBroken.verdict.includes("FAIL") && sMarksBroken.verdict.includes("dropped"), `Broken marks-only summary unclear: ${sMarksBroken.verdict}`);

    const sMarksFixed = await runStreamCase("marks_only_final_chunk", "corrected");
    assert(sMarksFixed.finalWord === "aligned." && sMarksFixed.missedWords.length === 0, `Corrected marks-only should apply aligned.`);
    assert(sMarksFixed.verdict.includes("VERIFIED PASS"), `Corrected marks-only should PASS`);

    const shot1 = await captureScreenshot("01-streaming-api-sandbox.png");

    // REGRESSION: Switch away (Corrected -> Broken) and back (Broken -> Corrected) without running again:
    // Old VERIFIED PASS must NOT reappear while transcript/metrics are cleared; it must stay labeled Previous run.
    await evalJs(`document.querySelector('[data-testid="client-broken"]').click()`);
    await sleep(120);
    const afterClientSwitch = await evalJs(`({
      state: document.querySelector('[data-testid="stream-verdict-banner"]')?.getAttribute('data-verdict-state'),
      verdictText: document.querySelector('[data-testid="stream-verdict-banner"]')?.textContent?.trim() || '',
      prevNote: document.querySelector('[data-testid="previous-run-note"]')?.textContent?.trim() || '',
      observedOrder: document.querySelector('[data-testid="observed-sentence-order"]')?.textContent?.trim() || '',
      confirmedChunk: document.querySelector('[data-testid="confirmed-chunk-index"]')?.textContent?.trim() || '',
      finalWord: document.querySelector('[data-testid="observed-final-word"]')?.textContent?.trim() || '',
      highlightedCount: document.querySelectorAll('.word-token.highlighted').length,
      savedRunRows: document.querySelectorAll('[aria-label="Persisted stream runs"] tbody tr').length
    })`);
    assert(
      afterClientSwitch.state === "not-run" &&
        !afterClientSwitch.verdictText.includes("VERIFIED PASS") &&
        afterClientSwitch.verdictText.includes("Not yet run") &&
        afterClientSwitch.prevNote.includes("Marks-only final chunk") &&
        afterClientSwitch.prevNote.includes("Corrected client") &&
        afterClientSwitch.observedOrder === "—" &&
        afterClientSwitch.confirmedChunk === "-1" &&
        afterClientSwitch.finalWord === "—" &&
        afterClientSwitch.highlightedCount === 0 &&
        afterClientSwitch.savedRunRows >= 6,
      `Stale verdict/metrics leaked after switching client without running: ${JSON.stringify(afterClientSwitch)}`
    );

    // Switch BACK to Corrected client without pressing Run & play -> must STILL stay not-run with Previous run label
    await evalJs(`document.querySelector('[data-testid="client-corrected"]').click()`);
    await sleep(120);
    const afterSwitchBack = await evalJs(`({
      state: document.querySelector('[data-testid="stream-verdict-banner"]')?.getAttribute('data-verdict-state'),
      verdictText: document.querySelector('[data-testid="stream-verdict-banner"]')?.textContent?.trim() || '',
      prevNote: document.querySelector('[data-testid="previous-run-note"]')?.textContent?.trim() || '',
      observedOrder: document.querySelector('[data-testid="observed-sentence-order"]')?.textContent?.trim() || '',
      confirmedChunk: document.querySelector('[data-testid="confirmed-chunk-index"]')?.textContent?.trim() || '',
      finalWord: document.querySelector('[data-testid="observed-final-word"]')?.textContent?.trim() || '',
      highlightedCount: document.querySelectorAll('.word-token.highlighted').length,
      savedRunRows: document.querySelectorAll('[aria-label="Persisted stream runs"] tbody tr').length
    })`);
    assert(
      afterSwitchBack.state === "not-run" &&
        !afterSwitchBack.verdictText.includes("VERIFIED PASS") &&
        afterSwitchBack.verdictText.includes("Not yet run") &&
        afterSwitchBack.prevNote.includes("Marks-only final chunk") &&
        afterSwitchBack.prevNote.includes("Corrected client") &&
        afterSwitchBack.observedOrder === "—" &&
        afterSwitchBack.confirmedChunk === "-1" &&
        afterSwitchBack.finalWord === "—" &&
        afterSwitchBack.highlightedCount === 0 &&
        afterSwitchBack.savedRunRows >= 6,
      `Old VERIFIED PASS resurrected on switch-away-and-back with empty transcript/metrics: ${JSON.stringify(afterSwitchBack)}`
    );

    // Now RERUN the same selection (Marks-only final chunk + Corrected client) and confirm fresh verdict & metrics agree!
    const sMarksRerun = await runStreamCase("marks_only_final_chunk", "corrected");
    const rerunHighlightedCount = await evalJs(
      `document.querySelectorAll('.word-token.highlighted').length`
    );
    assert(
      sMarksRerun.verdict.includes("VERIFIED PASS") &&
        sMarksRerun.observedOrder === "s1 → s2 → s3" &&
        sMarksRerun.confirmedChunk === "2" &&
        sMarksRerun.finalWord === "aligned." &&
        rerunHighlightedCount === 25,
      `Fresh rerun verdict and metrics disagreed: ${JSON.stringify({ ...sMarksRerun, rerunHighlightedCount })}`
    );

    await evalJs(`document.querySelector('[data-testid="scenario-normal"]').click()`);
    await sleep(120);
    const afterScenarioSwitch = await evalJs(`({
      state: document.querySelector('[data-testid="stream-verdict-banner"]')?.getAttribute('data-verdict-state'),
      verdictText: document.querySelector('[data-testid="stream-verdict-banner"]')?.textContent?.trim() || '',
      prevNote: document.querySelector('[data-testid="previous-run-note"]')?.textContent?.trim() || '',
      observedOrder: document.querySelector('[data-testid="observed-sentence-order"]')?.textContent?.trim() || ''
    })`);
    assert(
      afterScenarioSwitch.state === "not-run" &&
        afterScenarioSwitch.verdictText.includes("Normal stream") &&
        afterScenarioSwitch.prevNote.includes("Marks-only final chunk") &&
        afterScenarioSwitch.observedOrder === "—",
      `Stale verdict leaked after switching scenario without running: ${JSON.stringify(afterScenarioSwitch)}`
    );

    await evalJs(`{
      window.__originalTimer = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => window.__originalTimer(fn, ms > 0 && ms < 1000 ? 3000 : ms, ...args);
    }`);
    const delayed = await runStreamCase("normal", "corrected");
    await evalJs(`{
      window.setTimeout = window.__originalTimer;
      delete window.__originalTimer;
    }`);
    assert(delayed.timestampCheck.includes("FAIL") && delayed.missedWords.length > 0 &&
      delayed.playbackCheck.includes("PASS"), "Audio completion must not manufacture missed highlights.");

    await evalJs(`document.querySelector('[data-testid="scenario-mid_stream_disconnect"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-testid="drop-after"]'))`);
    await evalJs(`{
      for (const [name, value] of [["drop-after","1"],["delay-ms","150"]]) {
        const control = document.querySelector('[data-testid="' + name + '"]');
        control.value = value;
        control.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }`);
    const earlierDrop = await runStreamCase("mid_stream_disconnect", "broken");
    const earlierRecovery = await runStreamCase("mid_stream_disconnect", "corrected");
    assert(earlierDrop.observedOrder === "s1 → s1 → s2 → s3" && earlierRecovery.verdict.includes("VERIFIED PASS"),
      "Delay and early interruption should preserve the corrected sequence.");
    const comparison = await evalJs(`document.querySelector('[data-testid="client-broken"]').textContent`);
    assert(comparison.includes("1 repeated") && comparison.includes("Last run"), "Previous failure must remain visible for comparison.");

    console.log("PASS Demo 1 (Streaming API Sandbox): above-the-fold layout, decode-failure gate, all 5 stream cases, switch-away-and-back attribution, and fresh rerun agreement verified.");

    // =========================================================================
    // DEMO 2: Reading Order Repair (PDF First Screen, Linked Highlight, Reordered Playback, Live Reload)
    // =========================================================================
    await evalJs(`document.querySelector('[data-testid="tab-pdf"]').click()`);
    await waitFor(
      `Boolean(
        document.querySelector('[data-testid="pdf-active-order-ids"]')?.textContent?.includes('blk_header') &&
        document.querySelector('[data-testid="real-pdf-canvas"]')?.width > 0 &&
        document.querySelectorAll('[data-testid^="pdf-word-"]').length > 15
      )`,
      10000,
      "populated PDF data and rendered local PDF canvas"
    );

    const pdfLayout = await evalJs(`({
      canvasTop: Math.round(document.querySelector('[data-testid="pdf-canvas-stage"]').getBoundingClientRect().top),
      canvasBottom: Math.round(document.querySelector('[data-testid="pdf-canvas-stage"]').getBoundingClientRect().bottom),
      seqBottom: Math.round(document.querySelector('[data-testid="pdf-sequence-list"]').getBoundingClientRect().bottom)
    })`);
    assert(pdfLayout.canvasTop < 220 && pdfLayout.canvasBottom <= 900, `PDF canvas should fit cleanly on first screen at 1440x900: ${JSON.stringify(pdfLayout)}`);

    const nonWhitePixels = await evalJs(`(() => {
      const c = document.querySelector('[data-testid="real-pdf-canvas"]');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 16) {
        if (d[i] < 240 || d[i+1] < 240 || d[i+2] < 240) dark++;
      }
      return dark;
    })()`);
    assert(nonWhitePixels > 500, `Real PDF canvas appears blank (${nonWhitePixels})`);

    const initialOrder = await evalJs(
      `document.querySelector('[data-testid="pdf-active-order-ids"]').textContent.trim()`
    );
    assert(
      initialOrder === "blk_header → blk_col1_a → blk_col2_a → blk_col1_b → blk_col2_b → blk_footer",
      `Unexpected initial row order: ${initialOrder}`
    );

    // Switch to Column Order & skip headers and footers
    await evalJs(`document.querySelector('[data-testid="order-mode-column"]').click()`);
    await sleep(180);
    await evalJs(`document.querySelector('[data-testid="toggle-skip-header-footer"]').click()`);
    await sleep(180);

    const repairedOrder = await evalJs(
      `document.querySelector('[data-testid="pdf-active-order-ids"]').textContent.trim()`
    );
    assert(repairedOrder === "blk_col1_a → blk_col1_b → blk_col2_a → blk_col2_b", `Unexpected column order: ${repairedOrder}`);

    const protectedBadge = await evalJs(
      `document.querySelector('[data-testid="protected-inline-badge"]')?.textContent?.trim() || ''`
    );
    assert(protectedBadge.includes("(n = 412)"), `Inline (n = 412) missing: ${protectedBadge}`);

    // Focus list item blk_col2_a -> verify visual link on PDF block overlay
    await evalJs(`document.querySelector('[data-testid="seq-item-blk_col2_a"]').focus()`);
    await sleep(120);
    const linkedAttr = await evalJs(
      `document.querySelector('[data-testid="pdf-block-blk_col2_a"]')?.getAttribute('data-linked')`
    );
    assert(linkedAttr === "true", `List selection did not link to PDF block overlay (data-linked=${linkedAttr})`);

    // Keyboard ArrowDown reorder on blk_col1_a -> puts blk_col1_b first, then verify ACTUAL playback starts with blk_col1_b!
    await evalJs(`{
      const el = document.querySelector('[data-testid="seq-item-blk_col1_a"]');
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    }`);
    await sleep(180);
    const customOrder = await evalJs(
      `document.querySelector('[data-testid="pdf-active-order-ids"]').textContent.trim()`
    );
    assert(customOrder === "blk_col1_b → blk_col1_a → blk_col2_a → blk_col2_b", `Keyboard reorder failed: ${customOrder}`);

    // Speed up to 2.5x and play from #1 to prove reordering changes the actual audio playback sequence
    await evalJs(`document.querySelector('[data-testid="pdf-speed-btn"]').click()`);
    await sleep(80);
    await evalJs(`document.querySelector('[data-testid="pdf-play-from-start"]').click()`);
    await waitFor(
      `document.querySelector('[data-testid="pdf-last-spoken-order"]')?.textContent?.includes('blk_col1_b → blk_col1_a')`,
      12000,
      "reordered audio playback sequence blk_col1_b -> blk_col1_a"
    );
    await evalJs(`document.querySelector('[data-testid="pdf-pause-btn"]')?.click()`);
    await sleep(150);

    // Self-check that our block-aware anchor validator accepts section-boundary word #1 and rejects real backward jumps
    verifyBackwardJumpGuardSelfCheck();

    const expectedColumnOrderIds = ["blk_col1_a", "blk_col1_b", "blk_col2_a", "blk_col2_b"];
    const readPdfSavedAnchor = async () =>
      await evalJs(`fetch('/api/pdf/workbench').then(r => r.json()).then(d => ({
        orderMode: d.savedState.orderMode,
        orderedBlockIds: d.orderedBlocks.map(b => b.blockId),
        blockId: d.savedState.activeBlockId,
        wordIndex: d.savedState.activeWordIndex,
        blockLabel: (d.blocks.find(b => b.blockId === d.savedState.activeBlockId)?.label) || d.savedState.activeBlockId,
        blocksWordCounts: Object.fromEntries(d.blocks.map(b => [b.blockId, b.words.length]))
      }))`);

    const reloadAndInspectPdf = async () => {
      await cdp.send("Page.reload", { ignoreCache: true }, sessionId);
      await waitFor(`Boolean(document.querySelector('[data-testid="tab-pdf"]'))`, 8000, "page reload");
      await evalJs(`document.querySelector('[data-testid="tab-pdf"]').click()`);
      await waitFor(
        `Boolean(
          document.querySelector('[data-testid="pdf-active-order-ids"]')?.textContent?.includes('blk_col1_a') &&
          document.querySelector('[data-testid="real-pdf-canvas"]')?.width > 0 &&
          document.querySelectorAll('.pdf-word-hotspot.active').length === 1 &&
          document.querySelectorAll('.pdf-overlay-block.is-anchored').length === 1
        )`,
        8000,
        "PDF tab, canvas, and restored visible highlights after reload"
      );
      const persistedAfter = await readPdfSavedAnchor();
      const domAfter = await evalJs(`({
        orderText: document.querySelector('[data-testid="pdf-active-order-ids"]').textContent.trim(),
        bannerText: document.querySelector('[data-testid="pdf-anchor-banner"]').textContent.trim(),
        activeWordTestIds: Array.from(document.querySelectorAll('.pdf-word-hotspot.active')).map(el => el.getAttribute('data-testid')),
        anchoredBlockTestIds: Array.from(document.querySelectorAll('.pdf-overlay-block.is-anchored')).map(el => el.getAttribute('data-testid'))
      })`);
      return { persistedAfter, domAfter };
    };

    // 1. Live playback reload (no Pause pressed): restore Column Order at 1x, anchor at blk_col1_a#0,
    // wait for SQLite saved state to advance along repaired order, then reload directly.
    await evalJs(`{
      document.querySelector('[data-testid="pdf-speed-btn"]').click();
      document.querySelector('[data-testid="order-mode-column"]').click();
    }`);
    await waitFor(
      `fetch('/api/pdf/workbench').then(r => r.json()).then(d => d.savedState.orderMode === 'column')`,
      5000,
      "persisted column order mode"
    );
    await evalJs(`document.querySelector('[data-testid="pdf-word-blk_col1_a-0"]').click()`);
    await waitFor(
      `fetch('/api/pdf/workbench').then(r => r.json()).then(d => d.savedState.activeBlockId === 'blk_col1_a' && d.savedState.activeWordIndex === 0)`,
      5000,
      "persisted initial blk_col1_a#0 anchor"
    );

    const liveStartAnchor = { blockId: "blk_col1_a", wordIndex: 0 };
    await evalJs(`document.querySelector('[data-testid="pdf-play-btn"]').click()`);
    await waitFor(
      `fetch('/api/pdf/workbench').then(r => r.json()).then(d => {
        const order = d.orderedBlocks.map(b => b.blockId);
        const pos = order.indexOf(d.savedState.activeBlockId);
        return (pos === 0 && d.savedState.activeWordIndex >= 2) || pos > 0;
      })`,
      10000,
      "live PDF playback persisting progress ahead of blk_col1_a word #3",
      60
    );
    const liveSavedBeforeReload = await readPdfSavedAnchor();
    const liveReload = await reloadAndInspectPdf();

    assert(
      liveReload.domAfter.orderText === "blk_col1_a → blk_col1_b → blk_col2_a → blk_col2_b",
      `Order lost on live reload: ${liveReload.domAfter.orderText}`
    );
    assertRestoredReadingAnchor({
      orderedBlockIds: expectedColumnOrderIds,
      startAnchor: liveStartAnchor,
      savedBeforeReload: {
        blockId: liveSavedBeforeReload.blockId,
        wordIndex: liveSavedBeforeReload.wordIndex
      },
      restoredAnchor: {
        blockId: liveReload.persistedAfter.blockId,
        wordIndex: liveReload.persistedAfter.wordIndex
      },
      restoredBlockLabel: liveReload.persistedAfter.blockLabel,
      visibleBanner: liveReload.domAfter.bannerText,
      activeWordTestIds: liveReload.domAfter.activeWordTestIds,
      anchoredBlockTestIds: liveReload.domAfter.anchoredBlockTestIds,
      requireExactMatch: false
    });

    const shot2 = await captureScreenshot("02-reading-order-repair.png");

    // 2. Section-boundary reload regression: start near the end of blk_col1_b (Left Column · Section 2),
    // play across the boundary into blk_col2_a (Right Column · Section 3 · word #1 / wordIndex 0),
    // pause on observable section transition, verify SQLite persisted blk_col2_a#0, then reload and verify
    // both restored state and visible PDF highlight match without falsely failing on word #1.
    const col1bLastWordIdx = Math.max(0, (liveReload.persistedAfter.blocksWordCounts.blk_col1_b ?? 1) - 1);
    const boundaryStartAnchor = { blockId: "blk_col1_b", wordIndex: col1bLastWordIdx };
    await evalJs(`document.querySelector('[data-testid="pdf-word-blk_col1_b-${col1bLastWordIdx}"]').click()`);
    await waitFor(
      `fetch('/api/pdf/workbench').then(r => r.json()).then(d => d.savedState.activeBlockId === 'blk_col1_b' && d.savedState.activeWordIndex === ${col1bLastWordIdx})`,
      5000,
      "persisted pre-boundary blk_col1_b anchor"
    );

    await evalJs(`document.querySelector('[data-testid="pdf-play-btn"]').click()`);
    await waitFor(
      `(() => {
        const banner = document.querySelector('[data-testid="pdf-anchor-banner"]')?.textContent || '';
        if (banner.includes('Right Column · Section 3')) {
          document.querySelector('[data-testid="pdf-pause-btn"]')?.click();
          return true;
        }
        return false;
      })()`,
      10000,
      "live playback crossing section boundary into blk_col2_a (Right Column · Section 3)",
      30
    );
    await waitFor(
      `Boolean(document.querySelector('[data-testid="pdf-play-btn"]')) && fetch('/api/pdf/workbench').then(r => r.json()).then(d => d.savedState.activeBlockId === 'blk_col2_a')`,
      5000,
      "paused and persisted blk_col2_a section-boundary anchor",
      50
    );

    const boundarySavedBeforeReload = await readPdfSavedAnchor();
    assert(
      boundarySavedBeforeReload.blockId === "blk_col2_a" && boundarySavedBeforeReload.wordIndex === 0,
      `Expected section-boundary anchor blk_col2_a#0 before reload, got ${boundarySavedBeforeReload.blockId}#${boundarySavedBeforeReload.wordIndex}`
    );

    const boundaryReload = await reloadAndInspectPdf();
    assert(
      boundaryReload.domAfter.orderText === "blk_col1_a → blk_col1_b → blk_col2_a → blk_col2_b",
      `Order lost on section-boundary reload: ${boundaryReload.domAfter.orderText}`
    );
    assertRestoredReadingAnchor({
      orderedBlockIds: expectedColumnOrderIds,
      startAnchor: boundaryStartAnchor,
      savedBeforeReload: {
        blockId: boundarySavedBeforeReload.blockId,
        wordIndex: boundarySavedBeforeReload.wordIndex
      },
      restoredAnchor: {
        blockId: boundaryReload.persistedAfter.blockId,
        wordIndex: boundaryReload.persistedAfter.wordIndex
      },
      restoredBlockLabel: boundaryReload.persistedAfter.blockLabel,
      visibleBanner: boundaryReload.domAfter.bannerText,
      activeWordTestIds: boundaryReload.domAfter.activeWordTestIds,
      anchoredBlockTestIds: boundaryReload.domAfter.anchoredBlockTestIds,
      requireExactMatch: true
    });

    // Import a file through the picker to exercise PDF.js independently of the bundled block map.
    const doc = await cdp.send("DOM.getDocument", {}, sessionId);
    const picker = await cdp.send("DOM.querySelector", {
      nodeId: doc.root.nodeId, selector: 'input[type="file"]'
    }, sessionId);
    await cdp.send("DOM.setFileInputFiles", {
      nodeId: picker.nodeId,
      files: [path.join(REPO_ROOT, "fixtures", "pdfs", "dyslexia_study_two_column.pdf")]
    }, sessionId);
    await waitFor(`document.querySelector('[data-testid="pdf-active-order-ids"]')?.textContent.includes("local-")`,
      8000, "local PDF extraction");
    await evalJs(`document.querySelector('[data-testid="repair-order"]').click()`);
    await waitFor(`document.querySelector('[data-testid="order-mode-column"]').getAttribute("aria-pressed")==="true"`,
      3000, "repair imported PDF");
    const untouched = await evalJs(`fetch('/api/pdf/workbench').then(r => r.json()).then(d => d.savedState)`);
    assert(untouched.activeBlockId === boundaryReload.persistedAfter.blockId &&
      untouched.activeWordIndex === boundaryReload.persistedAfter.wordIndex, "Import overwrote the sample anchor");

    console.log(
      `PASS Demo 2 (Reading Order Repair): PDF on first screen (${nonWhitePixels} ink samples), linked highlight, reordered audio sequence verified, live reload persisted at ${liveReload.persistedAfter.blockId}#${liveReload.persistedAfter.wordIndex} ("${liveReload.domAfter.bannerText}"), and section-boundary reload persisted at ${boundaryReload.persistedAfter.blockId}#${boundaryReload.persistedAfter.wordIndex} ("${boundaryReload.domAfter.bannerText}").`
    );

    // =========================================================================
    // DEMO 3: Dictation Review (REAL Unpacked Chrome MV3 Extension — Desktop + Keyboard + 390px)
    // =========================================================================
    await evalJs(`document.querySelector('[data-testid="tab-dictation"]').click()`);
    await waitFor(
      `document.documentElement.dataset.speechifyDictationExt === 'loaded' && Boolean(document.querySelector('[data-testid="sdrev-dock"]')) && !document.querySelector('[data-testid="sdrev-dock"]').hidden`,
      8000,
      "Chrome MV3 extension content script injected"
    );

    const extStatusText = await evalJs(
      `document.querySelector('[data-testid="extension-status-pill"]')?.textContent?.trim()`
    );
    assert(extStatusText === "Extension active", `Unexpected ext pill: ${extStatusText}`);

    await evalJs(`Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Try your own text').click()`);
    await waitFor(`!!document.querySelector('.dict-modal[open]')`);
    const checkCustom = async (pair, action) => {
      await evalJs(`{
        const inputs = document.querySelectorAll('.dict-modal textarea');
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        ${JSON.stringify(pair)}.forEach((value, i) => {
          set.call(inputs[i], value);
          inputs[i].dispatchEvent(new Event('input', {bubbles:true}));
        });
      }`);
      await waitFor(`document.querySelector('[data-testid="preview-verdict"]')?.dataset.action === '${action}'`,
        2000, "custom transcript review");
    };
    await checkCustom(["Pay $1,250", "Pay $1250."], "AUTO_INSERT");
    await checkCustom(["Pay €600 by Friday", "Pay €900 by Monday"], "HOLD_FOR_REVIEW");
    assert(await evalJs(`document.querySelectorAll('[data-testid="preview-verdict"] p b').length === 2`),
      "Preview must show both amount and date changes");
    await evalJs(`document.querySelector('.dict-modal').close()`);

    // Verify compact idle dock geometry
    const idleDockInfo = await evalJs(`({
      isIdle: document.querySelector('[data-testid="sdrev-dock"]').classList.contains('is-idle'),
      height: Math.round(document.querySelector('[data-testid="sdrev-dock"]').getBoundingClientRect().height)
    })`);
    assert(idleDockInfo.isIdle && idleDockInfo.height < 90, `Idle dock should be compact, got ${JSON.stringify(idleDockInfo)}`);

    const triggerExtDictate = async (fixtureId) => {
      await evalJs(`{
        const sel = document.querySelector('[data-testid="sdrev-fixture-select"]');
        sel.value = ${JSON.stringify(fixtureId)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('[data-testid="sdrev-dictate-btn"]').click();
      }`);
      await sleep(180);
    };

    // REGRESSION: Replacement composer invalidation on tab switch
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      window.__origEmailEl = email;
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("material_amount_error");
    await evalJs(`document.querySelector('[data-testid="tab-streaming"]').click()`);
    await sleep(160);
    assert(await evalJs(`!window.__origEmailEl.isConnected`), "Original textarea not unmounted");
    await evalJs(`document.querySelector('[data-testid="tab-dictation"]').click()`);
    await waitFor(`Boolean(document.querySelector('#composer-email'))`, 5000, "replacement composer mounted");
    await sleep(160);
    const replacementCheck = await evalJs(`(() => {
      const replacement = document.querySelector('#composer-email');
      replacement.focus();
      replacement.setSelectionRange(replacement.value.length, replacement.value.length);
      return {
        isNewInstance: replacement !== window.__origEmailEl,
        status: document.querySelector('[data-testid="sdrev-review-card"]')?.getAttribute('data-status') || '',
        hasApplySafe: Boolean(document.querySelector('[data-testid="sdrev-apply-safe-btn"]')),
        replacementValue: replacement.value
      };
    })()`);
    assert(
      replacementCheck.isNewInstance &&
        replacementCheck.status === "INVALIDATED_DETACHED" &&
        !replacementCheck.hasApplySafe &&
        replacementCheck.replacementValue === "Hi Maya,\n\nThanks for sending the renewal draft. ",
      `Replacement composer invalidation failed: ${JSON.stringify(replacementCheck)}`
    );
    await evalJs(`document.querySelector('[data-testid="sdrev-dismiss-invalid-btn"]').click()`);
    await sleep(140);

    // Fast path cleanup inserts directly into Email draft
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("fast_path_cleanup");
    const afterFastPath = await evalJs(`({
      email: document.querySelector('#composer-email').value,
      hasReviewCard: Boolean(document.querySelector('[data-testid="sdrev-review-card"]'))
    })`);
    assert(!afterFastPath.hasReviewCard && afterFastPath.email.includes("Friday afternoon."), "Fast path failed");

    // Material amount drift ($1,250 -> $1,520): verify BOTH composers stay completely unobstructed above dock!
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("material_amount_error");

    const expandedCheck = await evalJs(`(() => {
      const dock = document.querySelector('[data-testid="sdrev-dock"]');
      const dockRect = dock.getBoundingClientRect();
      const emailRect = document.querySelector('[data-testid="composer-card-email"]').getBoundingClientRect();
      const chatRect = document.querySelector('[data-testid="composer-card-chat"]').getBoundingClientRect();
      const cardText = document.querySelector('[data-testid="sdrev-review-card"]')?.textContent || '';
      return {
        isExpanded: dock.classList.contains('is-expanded'),
        dockTop: Math.round(dockRect.top),
        dockBottom: Math.round(dockRect.bottom),
        emailBottom: Math.round(emailRect.bottom),
        chatBottom: Math.round(chatRect.bottom),
        cardText,
        primaryLabel: document.querySelector('[data-testid="sdrev-apply-safe-btn"]')?.textContent?.trim() || '',
        hearLabel: document.querySelector('[data-testid="sdrev-readback-btn"]')?.textContent?.trim() || ''
      };
    })()`);
    assert(expandedCheck.isExpanded, "Dock did not expand on pending review");
    assert(
      expandedCheck.emailBottom <= expandedCheck.dockTop &&
        expandedCheck.chatBottom <= expandedCheck.dockTop &&
        expandedCheck.dockBottom <= 900,
      `Expanded dock overlapped composers or clipped viewport at 1440x900: ${JSON.stringify(expandedCheck)}`
    );
    assert(
      expandedCheck.cardText.includes("Spoken amount") &&
        expandedCheck.cardText.includes("$1,250") &&
        expandedCheck.cardText.includes("Proposed amount") &&
        expandedCheck.cardText.includes("$1,520"),
      `Amount comparison labels missing: ${expandedCheck.cardText}`
    );
    assert(expandedCheck.primaryLabel === "Keep spoken amount", `Expected 'Keep spoken amount', got '${expandedCheck.primaryLabel}'`);
    assert(expandedCheck.hearLabel === "Hear original", `Expected 'Hear original', got '${expandedCheck.hearLabel}'`);

    // REGRESSION: Focus Hear original and press real Enter key -> focus MUST stay on readback button through start & completion,
    // neither draft changes, and Tab continues cleanly to Accept rewrite -> Discard!
    const draftsBeforeReadback = await evalJs(`({
      email: document.querySelector('#composer-email').value,
      chat: document.querySelector('#composer-chat').value
    })`);
    await evalJs(`document.querySelector('[data-testid="sdrev-readback-btn"]').focus()`);
    await pressKey("Enter", "Enter", 13);

    const duringReadback = await evalJs(`({
      activeTag: document.activeElement?.tagName,
      activeTestId: document.activeElement?.getAttribute?.('data-testid') || null,
      btnText: document.querySelector('[data-testid="sdrev-readback-btn"]')?.textContent?.trim() || '',
      ariaPressed: document.querySelector('[data-testid="sdrev-readback-btn"]')?.getAttribute('aria-pressed'),
      email: document.querySelector('#composer-email').value,
      chat: document.querySelector('#composer-chat').value
    })`);
    assert(
      duringReadback.activeTestId === "sdrev-readback-btn" &&
        duringReadback.btnText === "Playing original..." &&
        duringReadback.ariaPressed === "true",
      `Focus dropped or playback did not start on Enter: ${JSON.stringify(duringReadback)}`
    );
    assert(
      duringReadback.email === draftsBeforeReadback.email &&
        duringReadback.chat === draftsBeforeReadback.chat,
      `Draft mutated on readback start: ${JSON.stringify(duringReadback)}`
    );

    const shot3 = await captureScreenshot("03-dictation-review-extension.png");

    // Wait for readback audio to finish naturally and verify focus STILL remains on Hear original
    await waitFor(
      `document.querySelector('[data-testid="sdrev-readback-btn"]')?.textContent?.trim() === 'Hear original'`,
      10000,
      "readback audio completion"
    );
    const afterReadback = await evalJs(`({
      activeTag: document.activeElement?.tagName,
      activeTestId: document.activeElement?.getAttribute?.('data-testid') || null,
      ariaPressed: document.querySelector('[data-testid="sdrev-readback-btn"]')?.getAttribute('aria-pressed'),
      email: document.querySelector('#composer-email').value,
      chat: document.querySelector('#composer-chat').value
    })`);
    assert(
      afterReadback.activeTestId === "sdrev-readback-btn" &&
        afterReadback.ariaPressed === "false",
      `Focus dropped to ${afterReadback.activeTag} after readback completed: ${JSON.stringify(afterReadback)}`
    );
    assert(
      afterReadback.email === draftsBeforeReadback.email &&
        afterReadback.chat === draftsBeforeReadback.chat,
      `Draft mutated on readback completion: ${JSON.stringify(afterReadback)}`
    );

    // Tab continues cleanly through review actions: Accept rewrite -> Discard
    await pressKey("Tab", "Tab", 9);
    const afterTab1 = await evalJs(`document.activeElement?.getAttribute?.('data-testid') || document.activeElement?.tagName`);
    assert(afterTab1 === "sdrev-apply-rewrite-btn", `Expected Tab to move to Accept rewrite, got ${afterTab1}`);
    await pressKey("Tab", "Tab", 9);
    const afterTab2 = await evalJs(`document.activeElement?.getAttribute?.('data-testid') || document.activeElement?.tagName`);
    assert(afterTab2 === "sdrev-cancel-btn", `Expected second Tab to move to Discard, got ${afterTab2}`);

    // KEYBOARD PATH: Tab from Email draft -> Team chat pauses review & inserts nothing into Team chat
    await evalJs(`document.querySelector('#composer-email').focus()`);
    await sleep(100);
    await pressKey("Tab", "Tab", 9);
    const kbPaused = await evalJs(`({
      activeId: document.activeElement?.id,
      status: document.querySelector('[data-testid="sdrev-review-card"]')?.getAttribute('data-status'),
      chatBadge: document.querySelector('[data-testid="focus-badge-chat"]')?.textContent?.trim(),
      chatVal: document.querySelector('#composer-chat').value
    })`);
    assert(kbPaused.activeId === "composer-chat", `Keyboard Tab did not move focus to Team chat: ${JSON.stringify(kbPaused)}`);
    assert(kbPaused.status === "PAUSED_OTHER_FIELD", `Keyboard focus switch did not pause review: ${JSON.stringify(kbPaused)}`);
    assert(kbPaused.chatBadge === "Focused", `Team chat focus badge did not update: ${JSON.stringify(kbPaused)}`);
    assert(kbPaused.chatVal === "Quick sync before noon: ", `Team chat modified during keyboard switch: ${kbPaused.chatVal}`);

    // KEYBOARD PATH: Shift+Tab back to Email draft, focus Keep spoken amount, press Enter -> inserts $1,250
    await pressKey("Tab", "Tab", 9, 8); // modifier 8 = Shift
    await sleep(120);
    const resumedStatus = await evalJs(
      `document.querySelector('[data-testid="sdrev-review-card"]')?.getAttribute('data-status')`
    );
    assert(resumedStatus === "HOLD_FOR_REVIEW", `Review did not resume on Shift+Tab back to Email draft: ${resumedStatus}`);
    await evalJs(`document.querySelector('[data-testid="sdrev-apply-safe-btn"]').focus()`);
    await pressKey("Enter", "Enter", 13);
    await sleep(150);
    const afterKbApply = await evalJs(`({
      email: document.querySelector('#composer-email').value,
      chat: document.querySelector('#composer-chat').value
    })`);
    assert(
      afterKbApply.email.includes("Keep the fee at $1,250 for the renewal.") &&
        !afterKbApply.email.includes("$1,520"),
      `Keyboard Enter did not insert $1,250 cleanly: ${afterKbApply.email}`
    );
    assert(afterKbApply.chat === "Quick sync before noon: ", `Team chat polluted: ${afterKbApply.chat}`);

    // KEYBOARD PATH: Escape discards pending review without mutating draft
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("material_date_change");
    const emailBeforeEsc = await evalJs(`document.querySelector('#composer-email').value`);
    await pressKey("Escape", "Escape", 27);
    const afterEsc = await evalJs(`({
      hasReviewCard: Boolean(document.querySelector('[data-testid="sdrev-review-card"]')),
      email: document.querySelector('#composer-email').value
    })`);
    assert(!afterEsc.hasReviewCard && afterEsc.email === emailBeforeEsc, `Escape did not discard cleanly: ${JSON.stringify(afterEsc)}`);

    // POINTER PATH: Target drift recovery, date shift, and spoken self-correction
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("material_negation_flip");
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(email, email.value + ' [Edit]');
      email.dispatchEvent(new Event('input', { bubbles: true }));
    }`);
    await sleep(140);
    const driftStatus = await evalJs(
      `document.querySelector('[data-testid="sdrev-review-card"]')?.getAttribute('data-status')`
    );
    assert(driftStatus === "TARGET_DRIFTED", `Expected TARGET_DRIFTED, got ${driftStatus}`);
    await evalJs(`document.querySelector('[data-testid="sdrev-cancel-btn"]').click()`);
    await sleep(120);

    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("spoken_self_correction");
    const selfCorrStatus = await evalJs(
      `document.querySelector('[data-testid="sdrev-review-card"]')?.getAttribute('data-status')`
    );
    assert(selfCorrStatus === "CONFIRM_SELF_CORRECTION", `Expected CONFIRM_SELF_CORRECTION, got ${selfCorrStatus}`);
    await evalJs(`document.querySelector('[data-testid="sdrev-apply-safe-btn"]').click()`);
    await sleep(140);
    assert(
      (await evalJs(`document.querySelector('#composer-email').value`)).includes("Set the budget to $4,500."),
      "Spoken self-correction text not inserted"
    );

    // =========================================================================
    // MOBILE 390px CHECK + PENDING DICTATION REVIEW SCREENSHOT (390 x 844)
    // =========================================================================
    await setViewport(390, 844);
    await evalJs(`{
      const email = document.querySelector('#composer-email');
      email.focus();
      email.setSelectionRange(email.value.length, email.value.length);
    }`);
    await triggerExtDictate("material_amount_error");
    await sleep(180);

    const mobileDockCheck = await evalJs(`(() => {
      const dock = document.querySelector('[data-testid="sdrev-dock"]');
      const r = dock.getBoundingClientRect();
      const protoTag = document.querySelector('.prototype-tag').getBoundingClientRect();
      const applyBtn = document.querySelector('[data-testid="sdrev-apply-safe-btn"]').getBoundingClientRect();
      const hearBtn = document.querySelector('[data-testid="sdrev-readback-btn"]').getBoundingClientRect();
      const cancelBtn = document.querySelector('[data-testid="sdrev-cancel-btn"]').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        protoTagRight: Math.round(protoTag.right),
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        applyVisible: applyBtn.bottom <= window.innerHeight && applyBtn.right <= window.innerWidth,
        hearVisible: hearBtn.bottom <= window.innerHeight && hearBtn.right <= window.innerWidth,
        cancelVisible: cancelBtn.bottom <= window.innerHeight && cancelBtn.right <= window.innerWidth
      };
    })()`);
    assert(
      mobileDockCheck.overflow <= 0 &&
        mobileDockCheck.protoTagRight <= 390 &&
        mobileDockCheck.left >= 0 &&
        mobileDockCheck.right <= 390 &&
        mobileDockCheck.top >= 0 &&
        mobileDockCheck.bottom <= 844 &&
        mobileDockCheck.applyVisible &&
        mobileDockCheck.hearVisible &&
        mobileDockCheck.cancelVisible,
      `Mobile 390px pending dictation review clipped or overflowed: ${JSON.stringify(mobileDockCheck)}`
    );

    const shot4 = await captureScreenshot("04-dictation-review-mobile-390.png");
    await evalJs(`document.querySelector('[data-testid="sdrev-cancel-btn"]').click()`);
    await sleep(120);

    console.log(
      "PASS Demo 3 (Chrome MV3 Dictation Review Extension): compact idle dock, unobstructed desktop composers, keyboard + pointer paths, replacement-composer invalidation, and 390px mobile fit verified."
    );

    // =========================================================================
    // RESPONSIVE OVERFLOW CHECK (1440px, 768px, 390px across all 3 tabs)
    // =========================================================================
    for (const width of [1440, 768, 390]) {
      await setViewport(width, 900);
      for (const tabTestId of ["tab-streaming", "tab-pdf", "tab-dictation"]) {
        await evalJs(`document.querySelector('[data-testid="${tabTestId}"]').click()`);
        await sleep(150);
        const overflow = await evalJs(
          `document.documentElement.scrollWidth - window.innerWidth`
        );
        assert(
          overflow <= 0,
          `Horizontal overflow of ${overflow}px detected on ${tabTestId} at ${width}px`
        );
      }
    }
    console.log("PASS Responsive Layout: 0px horizontal overflow across 1440px, 768px, and 390px.");

    // =========================================================================
    // ZERO OUTBOUND NETWORK REQUESTS CHECK
    // =========================================================================
    const allowedPrefixes = [
      "http://127.0.0.1",
      "http://localhost",
      "chrome-extension://",
      "data:",
      "blob:"
    ];
    const outbound = observedUrls.filter(
      (u) => !allowedPrefixes.some((prefix) => u.startsWith(prefix))
    );
    assert(
      outbound.length === 0,
      `Detected outbound network requests: ${JSON.stringify(outbound)}`
    );
    assert(consoleErrors.length === 0, `Browser console errors: ${consoleErrors.join(" | ")}`);

    console.log(
      `PASS Network Isolation: ${observedUrls.length} local/extension requests observed, 0 outbound requests.`
    );
    console.log(`Screenshots saved:\n  - ${shot1}\n  - ${shot2}\n  - ${shot3}\n  - ${shot4}`);
  } finally {
    try {
      ws.close();
    } catch {
      // ignore
    }
    chromeProc.kill("SIGTERM");
    serverProc.kill("SIGTERM");
    await sleep(300);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
