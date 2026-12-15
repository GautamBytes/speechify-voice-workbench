import { describe, expect, it } from "vitest";
import { evaluateDictationRewrite as review } from "../src/shared/dictationClassifier";

describe("Review only safe formatting automatically", () => {
  it.each([
    ["Do not send today. Send tomorrow.", "Send today. Do not send tomorrow.", "NEGATION_FLIPPED"],
    ["Don't cancel the order", "Cancel the order", "NEGATION_FLIPPED"],
    ["Move to Friday", "Move to Monday", "DATE_CHANGED"],
    ["Meet on June 18, 2026", "Meet on June 18, 2027", "DATE_CHANGED"],
    ["Due 07/12/2026", "Due 07/11/2026", "DATE_CHANGED"],
    ["Due 2026-10-12", "Due 2026-10-21", "DATE_CHANGED"],
    ["Fee €1,200", "Fee €1900", "AMOUNT_CHANGED"],
    ["Fee ₹1,00,000", "Fee ₹10,000", "AMOUNT_CHANGED"],
    ["Fee £25", "Fee $25", "AMOUNT_CHANGED"],
    ["Pay USD 350", "Pay USD 530", "AMOUNT_CHANGED"],
    ["Discount 15%", "Discount 51%", "QUANTITY_CHANGED"],
    ["Send 12 boxes", "Send 21 boxes", "QUANTITY_CHANGED"],
    ["Send ten boxes", "Send two boxes", "QUANTITY_CHANGED"],
    ["Send it to Mia", "Send it to Maya", "MEANING_CHANGED"],
    ["Apply -10%", "Apply 10%", "QUANTITY_CHANGED"],
    ["Charge $100 then refund $25", "Charge $25 then refund $100", "AMOUNT_CHANGED"]
  ])("holds %s → %s", (before, after, kind) => {
    const decision = review(before, after);
    expect(decision.action).toBe("HOLD_FOR_REVIEW");
    expect(decision.changes.map((c) => c.kind)).toContain(kind);
    expect(decision.recommendedText).toBe(before);
  });

  it.each([
    ["Pay $1,250", "Pay $1250."],
    ["Send €1,200.00", "Send €1200"],
    ["Send ₹1,00,000", "Send ₹100000."],
    ["Um, send uh 10 boxes", "Send 10 boxes."],
    ["Don’t send it", "Do not send it."],
    ["Discount 10 percent", "Discount 10%."]
  ])("allows %s → %s", (before, after) => {
    expect(review(before, after).action).toBe("AUTO_INSERT");
  });

  it("retains all other changes when a speaker corrects a number", () => {
    const result = review(
      "Do not approve $4000, actually make that $4500 on Friday",
      "Approve $4500 on Monday."
    );
    expect(result.action).toBe("HOLD_FOR_REVIEW");
    expect(result.changes.map((c) => c.kind)).toEqual(
      expect.arrayContaining(["DATE_CHANGED", "NEGATION_FLIPPED"])
    );
  });
  it("does not let a substring match count as a complete correction", () => {
    expect(review("Pay $5, I mean $50", "Pay $500").action).toBe("HOLD_FOR_REVIEW");
  });
  it("recognizes a corrected quantity with its original context", () => {
    expect(review("Send 12, actually make that 14 boxes", "Send 14 boxes.").action).toBe(
      "CONFIRM_SELF_CORRECTION"
    );
  });
});
