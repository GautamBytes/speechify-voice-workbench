# Browser verification guide

Use a dedicated Chromium profile with the unpacked extension. For an automated check, run `npm run build` and `npm run verify:browser` from the project root. The harness uses an isolated SQLite file and temporary browser profile.

## Dictation

1. Open [Dictation](http://127.0.0.1:4410/?view=dictation) and check that **Extension active** appears.
2. Select the amount example and **Dictate sample**. Compare the $1,250 spoken amount with the $1,520 proposal. **Hear original** should play a local clip and show a waveform.
3. Select Team chat. Review pauses. Return to the original email without changing its contents or selection to continue. Moving the caret requires explicit confirmation of the new insertion point. Replacing the original composer invalidates the pending insert.
4. In **Try your own text**, compare “Pay €600 by Friday” with “Pay €900 by Monday”. Both changes should appear. The playground leaves the draft fields unchanged.

## Streaming

1. Select **Mid-stream disconnect** with the default interruption after sentence two. Run the broken client. The expected failure is a repeated second sentence despite HTTP 200.
2. Select **Corrected client** and run again. Each sentence plays once. The previous attempt remains visible alongside the corrected result. Changing the speed, scenario, delay or interruption point clears the comparison.
3. Compare both clients under **Marks-only final chunk**. The corrected client keeps the last word “aligned.”. Expand **Technical details** for the event trace.

## Reading order

1. Open **PDF reader**. Check that the initial row order crosses columns. Choose **Repair order** and **Skip headers and footers**. The sample size should remain visible.
2. Play the sample, then reload during playback. Confirm the same section and listening position restore. Select a section and use the arrow controls, or drag it into a different position.
3. Import a text PDF. Review the detected first-page order and return to the sample. The saved sample position should be unchanged.

**Reset** restores the demo database. Use a dedicated database for rehearsals if you need to retain past runs.
