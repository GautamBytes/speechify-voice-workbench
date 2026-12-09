# Demo Recording Runbook (75–90 Seconds)

**Frame:** Independent Speechify-inspired local prototype running 100% offline on `http://127.0.0.1:4410` with real local WAV audio, a rendered two-column synthetic PDF, SQLite WAL state, and an unpacked Chrome Manifest V3 extension loaded from `dist/extension`.

---

## Pre-Recording Setup (15 Seconds)

1. Build and start with a fresh disposable SQLite database:
   ```bash
   npm run build
   rm -f /tmp/speechify-recording.sqlite*
   HOST=127.0.0.1 PORT=4410 SPEECHIFY_WORKBENCH_DB=/tmp/speechify-recording.sqlite npm start
   ```
2. In Chrome (`chrome://extensions` with **Developer mode** enabled), click **Load unpacked** and select `dist/extension`.
3. Open `http://127.0.0.1:4410` at `1440×900` with system audio capture enabled.

---

## Beat 1 — Streaming API Sandbox (~30s)

1. Start on **Streaming API Sandbox** (`Mid-stream disconnect` + `Broken client` selected, `1x` audio).
2. Click **Run & play**.
   - **What viewers see & hear:** Sentences play with live word highlighting, the local harness drops the stream after `s2`, and the broken client **audibly repeats `s2`** (`s1 → s2 → s2 → s3`). The verdict card immediately flags **`Failed despite HTTP 200 — reconnecting repeated a sentence`** before opening `Technical details`.
3. Switch to **Corrected client** and click **Run & play**.
   - **What viewers see & hear:** Reconnect resumes once from the last played chunk; `s1 → s2 → s3` plays cleanly (`VERIFIED PASS`).
4. Briefly switch to **Marks-only final chunk** (`Broken client` drops `"aligned."` outlined in red; `Corrected client` highlights `"aligned."` cleanly). Optionally expand **Technical details** to show the SSE trace and saved runs.

---

## Beat 2 — Reading Order Repair (~25s)

1. Click **Reading Order Repair**. The actual local PDF appears on the first screen with numbered overlays (`1–6`).
2. In **Row order**, point out `2` (left column) jumping across the gutter to `3` (right column). Click **Play** briefly so viewers hear the jump, then click **Pause**.
3. Switch to **Column order** and check **Skip headers and footers**.
   - **What viewers see:** Header & footer dim as `SKIP`, inline **`Kept: (n = 412)`** remains highlighted on the PDF, and selecting/hovering any item in **Reading sequence** highlights its exact PDF block.
4. Click **Play**, let it advance past word `#3`, then reload (`Cmd+R`) — both the repaired column order and live playback position restore from SQLite.

---

## Beat 3 — Dictation Review (~25s)

1. Click **Dictation Review**. Notice **`Extension active`**, both **Email draft** and **Team chat** side-by-side with live `Focused` / `Inactive` badges, and the compact **Dictation** dock at the bottom.
2. Focus **Email draft**:
   - Select **`Ordinary Cleanup (Fast Path)`** → click **Dictate** → inserts directly with no confirmation step.
   - Select **`Amount Drift ($1,250 → $1,520)`** → click **Dictate** → the dock expands below both composers showing **`Spoken amount $1,250`** vs **`Proposed amount $1,520`**. Click **Hear original** to play local audio read-back.
3. Click (or press `Tab`) into **Team chat** while the review is open:
   - **What viewers see:** Both drafts remain visible; **Team chat** switches to `Focused`, the dock displays **`Paused — focus moved to Team chat · Nothing inserted`**, and **Team chat** stays completely untouched.
4. Return focus to **Email draft** and click **Keep spoken amount** → `"Keep the fee at $1,250 for the renewal."` inserts into **Email draft**.

---

## Reset After Recording

Click **Reset** in the top-right header (or run `SPEECHIFY_WORKBENCH_DB=/tmp/speechify-recording.sqlite npm run reset`).
