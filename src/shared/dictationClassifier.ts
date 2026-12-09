import type {
  DictationFixture,
  DictationReviewDecision,
  MaterialChangeItem
} from "./types.js";

export const DICTATION_FIXTURES: DictationFixture[] = [
  {
    id: "fast_path_cleanup",
    label: "Ordinary Cleanup (Fast Path)",
    rawTranscript: "um yeah we can uh send the updated slides over by friday afternoon",
    polishedRewrite: "We can send the updated slides over by Friday afternoon.",
    safeOriginalCleaned: "We can send the updated slides over by Friday afternoon.",
    readbackAudioFile: "dictation_fast_path.wav",
    readbackText: "We can send the updated slides over by Friday afternoon."
  },
  {
    id: "material_amount_error",
    label: "Amount Drift ($1,250 → $1,520)",
    rawTranscript: "keep the fee at $1,250 for the renewal",
    polishedRewrite: "Keep the fee at $1,520 for the renewal.",
    safeOriginalCleaned: "Keep the fee at $1,250 for the renewal.",
    readbackAudioFile: "dictation_amount_raw.wav",
    readbackText: "Original dictation: Keep the fee at one thousand two hundred fifty dollars for the renewal."
  },
  {
    id: "material_negation_flip",
    label: "Negation Flip (do not waive → waive)",
    rawTranscript: "do not waive the renewal penalty on this contract",
    polishedRewrite: "Waive the renewal penalty on this contract.",
    safeOriginalCleaned: "Do not waive the renewal penalty on this contract.",
    readbackAudioFile: "dictation_negation_raw.wav",
    readbackText: "Original dictation: Do not waive the renewal penalty on this contract."
  },
  {
    id: "material_date_change",
    label: "Date Shift (June 18 → June 16)",
    rawTranscript: "move the launch to Thursday, June 18",
    polishedRewrite: "Move the launch to Tuesday, June 16.",
    safeOriginalCleaned: "Move the launch to Thursday, June 18.",
    readbackAudioFile: "dictation_date_raw.wav",
    readbackText: "Original dictation: Move the launch to Thursday, June eighteenth."
  },
  {
    id: "spoken_self_correction",
    label: "Spoken Self-Correction ($4,000 → $4,500)",
    rawTranscript: "set the budget to $4,000 uh actually make that $4,500",
    polishedRewrite: "Set the budget to $4,500.",
    safeOriginalCleaned: "Set the budget to $4,500.",
    readbackAudioFile: "dictation_self_correction.wav",
    readbackText: "Spoken self-correction: Set the budget to four thousand, actually make that four thousand five hundred dollars."
  }
];

const CURRENCY_RE = /\$[\d,]+(?:\.\d{2})?/g;
const NEGATION_RE = /\b(do not|don't|cannot|can't|will not|won't|never|no longer|not)\b/gi;
const DATE_RE =
  /\b(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\b/gi;
const SELF_CORRECTION_RE =
  /\b(?:actually\s+make\s+that|sorry,?\s+make\s+that|no\s+wait,?\s+make\s+that|i\s+mean)\s+(.+)$/i;

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Deterministic classifier separating harmless formatting edits (fast path) from
 * material semantic changes (amounts, negations, dates) and spoken self-corrections.
 */
export function evaluateDictationRewrite(
  rawTranscript: string,
  polishedRewrite: string,
  safeOriginalCleaned?: string
): DictationReviewDecision {
  const changes: MaterialChangeItem[] = [];

  // 1. Check explicit spoken self-correction cue first
  const selfMatch = rawTranscript.match(SELF_CORRECTION_RE);
  if (selfMatch) {
    const rawAmounts = rawTranscript.match(CURRENCY_RE) ?? [];
    const rewriteAmounts = polishedRewrite.match(CURRENCY_RE) ?? [];
    const intendedTarget = selfMatch[1].trim();
    const targetMatchesRewrite =
      rewriteAmounts.length > 0 &&
      rawAmounts.length >= 2 &&
      normalizeToken(rewriteAmounts[rewriteAmounts.length - 1]) ===
        normalizeToken(rawAmounts[rawAmounts.length - 1]);

    if (targetMatchesRewrite || normalizeToken(polishedRewrite).includes(normalizeToken(intendedTarget))) {
      changes.push({
        kind: "SPOKEN_SELF_CORRECTION",
        rawFragment: rawAmounts.length >= 2 ? `${rawAmounts[0]} → "${selfMatch[0]}"` : rawTranscript,
        rewriteFragment: rewriteAmounts[rewriteAmounts.length - 1] ?? intendedTarget,
        explanation:
          "Speaker corrected themselves mid-utterance; rewrite kept the speaker's final intended value rather than introducing a rewrite error."
      });
      return {
        action: "CONFIRM_SELF_CORRECTION",
        summary: `Spoken self-correction detected (${changes[0].rawFragment} → ${changes[0].rewriteFragment}). Not a rewrite error.`,
        changes,
        recommendedText: polishedRewrite
      };
    }
  }

  // 2. Compare currency amounts
  const rawAmounts = (rawTranscript.match(CURRENCY_RE) ?? []).map(normalizeToken);
  const rewriteAmounts = (polishedRewrite.match(CURRENCY_RE) ?? []).map(normalizeToken);
  if (rawAmounts.join("|") !== rewriteAmounts.join("|")) {
    changes.push({
      kind: "AMOUNT_CHANGED",
      rawFragment: rawAmounts.join(", ") || "(none)",
      rewriteFragment: rewriteAmounts.join(", ") || "(removed)",
      explanation: `Rewrite altered a monetary amount (${rawAmounts.join(", ")} → ${rewriteAmounts.join(", ")}).`
    });
  }

  // 3. Compare negation polarity
  const rawNegs = (rawTranscript.match(NEGATION_RE) ?? []).map(normalizeToken);
  const rewriteNegs = (polishedRewrite.match(NEGATION_RE) ?? []).map(normalizeToken);
  if ((rawNegs.length > 0) !== (rewriteNegs.length > 0)) {
    changes.push({
      kind: "NEGATION_FLIPPED",
      rawFragment: rawNegs.length > 0 ? `"${rawNegs.join(", ")}" present` : "affirmative",
      rewriteFragment: rewriteNegs.length > 0 ? `"${rewriteNegs.join(", ")}" added` : "negation dropped",
      explanation: "Rewrite inverted the negation polarity of the instruction."
    });
  }

  // 4. Compare calendar dates
  const rawDates = (rawTranscript.match(DATE_RE) ?? []).map(normalizeToken);
  const rewriteDates = (polishedRewrite.match(DATE_RE) ?? []).map(normalizeToken);
  if (rawDates.join("|") !== rewriteDates.join("|")) {
    changes.push({
      kind: "DATE_CHANGED",
      rawFragment: (rawTranscript.match(DATE_RE) ?? []).join(", ") || "(none)",
      rewriteFragment: (polishedRewrite.match(DATE_RE) ?? []).join(", ") || "(removed)",
      explanation: `Rewrite changed an explicit date (${(rawTranscript.match(DATE_RE) ?? []).join(", ")} → ${(polishedRewrite.match(DATE_RE) ?? []).join(", ")}).`
    });
  }

  if (changes.length > 0) {
    return {
      action: "HOLD_FOR_REVIEW",
      summary: `Held before insert: ${changes.map((c) => c.kind.replace(/_/g, " ")).join(", ")}.`,
      changes,
      recommendedText: safeOriginalCleaned || rawTranscript
    };
  }

  return {
    action: "AUTO_INSERT",
    summary: "Formatting and filler cleanup only — inserted directly via fast path.",
    changes: [],
    recommendedText: polishedRewrite
  };
}
