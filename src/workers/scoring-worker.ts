import { prisma } from "../shared/db";
import { consume, QUEUES } from "../shared/broker";
import {
  evaluateSheet,
  KeyRule,
  mean,
  stdDev,
  normalise,
} from "../shared/scoring";

interface QuestionChange {
  question: number;
  oldDelta: number;
  newDelta: number;
  dropped: boolean;
}

// normalised = (raw - shift mean) / shift std * overall std + overall mean
async function recomputeNormalisation() {
  const all = await prisma.examResult.findMany({
    include: { applicant: { include: { answerSheet: true } } },
  });
  if (all.length === 0) return;

  const overallMean = mean(all.map((r) => r.rawMarks));
  const overallStd = stdDev(all.map((r) => r.rawMarks));

  const byShift = new Map<number, typeof all>();
  for (const r of all) {
    const shift = r.applicant.answerSheet?.shiftNumber ?? 1;
    byShift.set(shift, [...(byShift.get(shift) ?? []), r]);
  }

  for (const [, rows] of byShift) {
    const sMean = mean(rows.map((r) => r.rawMarks));
    const sStd = stdDev(rows.map((r) => r.rawMarks));
    for (const r of rows) {
      await prisma.examResult.update({
        where: { id: r.id },
        data: {
          normalisedMarks: normalise(
            r.rawMarks,
            sMean,
            sStd,
            overallMean,
            overallStd,
          ),
        },
      });
    }
  }
}

async function scoreBatchOrShift(shiftNumber: number, keyVersion: number) {
  const key = await prisma.answerKeyVersion.findUnique({
    where: { shiftNumber_version: { shiftNumber, version: keyVersion } },
  });
  if (!key) return;

  const rules = key.rules as unknown as KeyRule[];
  const sheets = await prisma.answerSheet.findMany({ where: { shiftNumber } });

  for (const sheet of sheets) {
    const responses = sheet.responses as (string | null)[];
    const { rawMarks, wrongCount, perQuestion } = evaluateSheet(
      responses,
      rules,
    );
    const existing = await prisma.examResult.findUnique({
      where: { applicantId: sheet.applicantId },
    });

    if (!existing) {
      await prisma.examResult.create({
        data: {
          applicantId: sheet.applicantId,
          revision: 1,
          keyVersion,
          rawMarks,
          normalisedMarks: rawMarks,
          wrongCount,
          questionDiffs: perQuestion,
        },
      });
    } else if (existing.keyVersion < keyVersion) {
      const prevScores = (existing.questionDiffs as number[]) || [];
      const changes: QuestionChange[] = [];
      for (let i = 0; i < perQuestion.length; i++) {
        if (prevScores[i] !== perQuestion[i]) {
          changes.push({
            question: i + 1,
            oldDelta: prevScores[i],
            newDelta: perQuestion[i],
            dropped: rules[i].dropped,
          });
        }
      }
      // Compare-and-set: the WHERE condition is re-checked by Postgres at write
      // time. Only the first worker matches; the second finds keyVersion already
      // updated, matches 0 rows, and does nothing.
      await prisma.examResult.updateMany({
        where: {
          applicantId: sheet.applicantId,
          keyVersion: { lt: keyVersion },
        },
        data: {
          revision: { increment: 1 },
          keyVersion,
          rawMarks,
          wrongCount,
          changeReason: `Re-scored against Answer Key v${keyVersion}`,
          questionDiffs: changes as unknown as object,
        },
      });
    }
  }

  await recomputeNormalisation();
}

console.log("Scoring Worker listening...");

consume(QUEUES.SCAN_BATCH_SCORE, async ({ payload }) => {
  const sheets = await prisma.answerSheet.findMany({
    where: { batchId: payload.batchId },
  });
  const shifts = Array.from(new Set(sheets.map((s) => s.shiftNumber)));

  for (const shift of shifts) {
    const latestKey = await prisma.answerKeyVersion.findFirst({
      where: { shiftNumber: shift },
      orderBy: { version: "desc" },
    });
    if (latestKey) await scoreBatchOrShift(shift, latestKey.version);
  }
});

consume(QUEUES.KEY_REVISION_RESCORE, async ({ payload }) => {
  await scoreBatchOrShift(payload.shiftNumber, payload.version);
});
