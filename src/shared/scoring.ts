export interface KeyRule {
  q: number;
  validOptions: string[];
  dropped: boolean;
}

export function evaluateSheet(responses: (string | null)[], rules: KeyRule[]) {
  let rawMarks = 0;
  let wrongCount = 0;
  const perQuestion: number[] = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const ans = responses[i] ?? null;
    let delta = 0;

    if (rule.dropped) delta = 1;
    else if (ans === null || ans === "") delta = 0;
    else if (rule.validOptions.includes(ans)) delta = 1;
    else {
      delta = -0.25;
      wrongCount++;
    }

    rawMarks += delta;
    perQuestion.push(delta);
  }
  return { rawMarks, wrongCount, perQuestion };
}

export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Population standard deviation (divide by N). Mention this choice in solution.md.
export const stdDev = (xs: number[]) => {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
};

export const round2 = (n: number) => Math.round(n * 100) / 100;

// normalised = (raw - shiftMean) / shiftStd * overallStd + overallMean
export function normalise(
  raw: number,
  shiftMean: number,
  shiftStd: number,
  overallMean: number,
  overallStd: number,
) {
  if (shiftStd === 0) return round2(overallMean); // everyone in the shift scored the same
  return round2(((raw - shiftMean) / shiftStd) * overallStd + overallMean);
}
