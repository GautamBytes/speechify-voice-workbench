import type { DictationFixture, DictationReviewDecision, MaterialChangeItem } from "./types.js";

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
    readbackText:
      "Original dictation: Keep the fee at one thousand two hundred fifty dollars for the renewal."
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
    readbackText:
      "Spoken self-correction: Set the budget to four thousand, actually make that four thousand five hundred dollars."
  }
];

type Category = "amount" | "quantity" | "date" | "negation";
interface Fact {
  category: Category;
  text: string;
  key: string;
  index: number;
}

const number = String.raw`(?:\d{1,3}(?:,\d{2})*,\d{3}|\d+)(?:\.\d+)?`;
const unit = String.raw`(?:[$€£₹¥]|\b(?:USD|EUR|GBP|INR|CAD|AUD|JPY)\b)`;
const patterns: Record<Category, RegExp> = {
  date: /\b(?:(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|today|tomorrow|yesterday|\d{1,4}[-/]\d{1,2}[-/]\d{1,4})\b/gi,
  amount: new RegExp("[-+−]?" + unit + "\\s*[-+−]?" + number + "|[-+−]?" + number + "\\s*" + unit, "gi"),
  negation: /\b(?:do not|cannot|will not|\w+n['’]t|never|no longer|no|not|without)\b/gi,
  quantity: new RegExp(
    "[-+−]?" +
      number +
      "(?:\\s*(?:%|percent\\b))?|\\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|hundred|thousand|million)\\b",
    "gi"
  )
};

function normalize(s: string) {
  return s
    .toLowerCase()
    .replaceAll("’", "'")
    .replaceAll("−", "-")
    .replace(/\bdon't\b/g, "do not")
    .replace(/\bcan't\b/g, "cannot")
    .replace(/\bwon't\b/g, "will not");
}

function facts(text: string): Fact[] {
  const found: Fact[] = [];
  let remaining = text;
  for (const category of Object.keys(patterns) as Category[]) {
    remaining = remaining.replace(patterns[category], (value: string, index: number) => {
      const key = normalize(value)
        .replace(/[,\s]/g, "")
        .replace(/percent$/, "%")
        .replace(/\.0+(?=\D|$)/, "");
      found.push({ category, text: value, key, index });
      return " ".repeat(value.length);
    });
  }
  return found.sort((a, b) => a.index - b.index);
}

function wording(text: string, items: Fact[]) {
  let result = text;
  for (const f of [...items].reverse()) {
    result = result.slice(0, f.index) + " " + f.key + " " + result.slice(f.index + f.text.length);
  }
  return normalize(result)
    .replace(/^\s*(?:um|uh)[, ]+yeah\b/, "")
    .replace(/\b(?:um+|uh+)\b/g, " ")
    .replace(/[.,!?;:](?=\s|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Only collapse the value immediately before a correction. Everything else still has to match.
function correction(text: string, original: Fact[]) {
  const cue =
    /\b(?:actually\s+make\s+that|sorry,?\s+make\s+that|no\s+wait,?\s+make\s+that|i\s+mean)\s+/i.exec(text);
  if (!cue) return;
  const before = original.filter((f) => f.index < cue.index).at(-1);
  const after = original.find((f) => f.index === cue.index + cue[0].length);
  if (!before || !after || before.category !== after.category || before.category === "negation") return;
  if (!/^[,\s]*(?:um|uh)?[,\s]*$/i.test(text.slice(before.index + before.text.length, cue.index))) return;
  return { before, after, resolved: text.slice(0, before.index) + text.slice(after.index) };
}

export function evaluateDictationRewrite(
  rawTranscript: string,
  polishedRewrite: string,
  safeOriginalCleaned?: string
): DictationReviewDecision {
  const edit = correction(rawTranscript, facts(rawTranscript));
  const source = edit?.resolved ?? rawTranscript;
  const a = facts(source),
    b = facts(polishedRewrite);
  const same = wording(source, a) === wording(polishedRewrite, b);
  if (same && edit) {
    return {
      action: "CONFIRM_SELF_CORRECTION",
      summary: "The rewrite keeps the speaker’s final value. Confirm it before inserting.",
      changes: [
        {
          kind: "SPOKEN_SELF_CORRECTION",
          rawFragment: rawTranscript.slice(edit.before.index, edit.after.index + edit.after.text.length),
          rewriteFragment: edit.after.text,
          explanation: "The speaker explicitly corrected this value."
        }
      ],
      recommendedText: polishedRewrite
    };
  }
  const changes: MaterialChangeItem[] = [];
  const compare = (category: Category, kind: MaterialChangeItem["kind"], explanation: string) => {
    const left = a.filter((f) => f.category === category);
    const right = b.filter((f) => f.category === category);
    if (left.length === right.length && left.every((f, i) => f.key === right[i].key)) {
      if (category !== "negation" || !left.length || same) return;
      changes.push({
        kind,
        rawFragment: source,
        rewriteFragment: polishedRewrite,
        explanation: "The words around a negative instruction changed. Check what it applies to."
      });
      return;
    }
    changes.push({
      kind,
      rawFragment: left.map((f) => f.text).join(", ") || "(none)",
      rewriteFragment: right.map((f) => f.text).join(", ") || "(removed)",
      explanation
    });
  };
  compare("amount", "AMOUNT_CHANGED", "Check the amount and currency.");
  compare("negation", "NEGATION_FLIPPED", "A negative instruction was added or removed.");
  compare("date", "DATE_CHANGED", "Check the day, month and year.");
  compare("quantity", "QUANTITY_CHANGED", "Check the number, sign or percentage.");
  if (!changes.length && (!same || !wording(source, a))) {
    changes.push({
      kind: "MEANING_CHANGED",
      rawFragment: source,
      rewriteFragment: polishedRewrite,
      explanation: "This edit goes beyond supported formatting and filler cleanup."
    });
  }
  if (changes.length)
    return {
      action: "HOLD_FOR_REVIEW",
      summary: changes.map((c) => c.explanation).join(" "),
      changes,
      recommendedText: safeOriginalCleaned || rawTranscript
    };
  return {
    action: "AUTO_INSERT",
    summary: "Only supported formatting or filler words changed.",
    changes,
    recommendedText: polishedRewrite
  };
}
