import { describe, it, expect } from "vitest";
import { normalise, evaluateSheet } from "../shared/scoring";

describe("normalise", () => {
  it("matches a hand-computed example", () => {
    // Shift scores [2, 4]: mean 3, std 1. Overall mean 5, std sqrt(5) = 2.236.
    // raw 2 -> z = (2 - 3) / 1 = -1 -> -1 * 2.236 + 5 = 2.76
    expect(normalise(2, 3, 1, 5, Math.sqrt(5))).toBe(2.76);
  });

  it("handles zero spread", () => {
    expect(normalise(3, 3, 0, 5, 2)).toBe(5);
  });
});

describe("evaluateSheet", () => {
  const rules = [
    { q: 1, validOptions: ["A"], dropped: false },
    { q: 2, validOptions: ["B", "C"], dropped: false },
    { q: 3, validOptions: ["D"], dropped: true },
  ];

  it("scores +1 correct, -0.25 wrong, +1 dropped", () => {
    // Q1 "A" correct (+1), Q2 "A" wrong (-0.25), Q3 dropped (+1) = 1.75
    expect(evaluateSheet(["A", "A", null], rules).rawMarks).toBe(1.75);
  });

  it("accepts any one of several correct answers", () => {
    // Q1 blank (0), Q2 "C" is valid (+1), Q3 dropped (+1) = 2
    expect(evaluateSheet([null, "C", null], rules).rawMarks).toBe(2);
  });
});
