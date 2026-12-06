// scoring-service.ts

import express from "express";
import crypto from "crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { uploadObject } from "../shared/s3";
import { QUEUES } from "../shared/broker";
import { flushOutbox } from "../shared/outbox";

const app = express();

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Methods",
    "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  );
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});
app.use(express.json({ limit: "10mb" }));
const prisma = new PrismaClient();

setInterval(() => flushOutbox(prisma).catch(console.error), 500);

// 1. Resumable & Idempotent Scanning Hub Batch Upload (Scenario 7)
app.post("/api/scans/upload-chunk", async (req, res) => {
  const { batchId, hubId, totalSheets, sheets } = req.body;
  // sheets: Array<{ applicantId, shiftNumber, responses: string[], rawImageBase64 }>

  await prisma.scanBatch.upsert({
    where: { id: batchId },
    create: { id: batchId, hubId, totalSheets },
    update: {},
  });

  let newlyIngested = 0;

  for (const sheet of sheets) {
    const imageBuffer = Buffer.from(
      sheet.rawImageBase64 || JSON.stringify(sheet.responses),
    );
    const imageHash = crypto
      .createHash("sha256")
      .update(imageBuffer)
      .digest("hex");

    // Invariant 4: a sheet is identified by its candidate, not by its content.
    // Two different candidates can have identical answers and must both be kept.
    const existing = await prisma.answerSheet.findUnique({
      where: { applicantId: sheet.applicantId },
    });
    if (existing) {
      // Same candidate uploaded again: harmless duplicate, skip it.
      // A different image for the same candidate is suspicious, so warn.
      if (existing.imageHash !== imageHash) {
        console.warn(
          `CONFLICT: applicant ${sheet.applicantId} re-uploaded a different sheet; keeping the first`,
        );
      }
      continue;
    }

    const s3Key = `sheets/shift-${sheet.shiftNumber}/${sheet.applicantId}.dat`;
    await uploadObject(s3Key, imageBuffer, "application/octet-stream");

    await prisma.answerSheet.create({
      data: {
        applicantId: sheet.applicantId,
        batchId,
        shiftNumber: sheet.shiftNumber,
        imageS3Key: s3Key,
        imageHash,
        responses: sheet.responses,
      },
    });
    newlyIngested++;
  }

  const totalInBatch = await prisma.answerSheet.count({ where: { batchId } });

  if (totalInBatch >= totalSheets) {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const batch = await tx.scanBatch.findUnique({ where: { id: batchId } });
      if (batch && batch.status !== "COMPLETE") {
        await tx.scanBatch.update({
          where: { id: batchId },
          data: { uploadedCount: totalInBatch, status: "COMPLETE" },
        });
        await tx.outboxEvent.create({
          data: {
            aggregateType: "ScanBatch",
            aggregateId: batchId,
            eventType: "ScanBatchCompleted",
            payload: { _queue: QUEUES.SCAN_BATCH_SCORE, batchId },
          },
        });
      }
    });
    await flushOutbox(prisma);
  } else {
    await prisma.scanBatch.update({
      where: { id: batchId },
      data: { uploadedCount: totalInBatch },
    });
  }

  res.json({
    batchId,
    newlyIngested,
    totalInBatch,
    complete: totalInBatch >= totalSheets,
  });
});

// 2. Publish Provisional or Revised Answer Key (Scenario 10)
app.post("/api/keys", async (req, res) => {
  const { shiftNumber, version, isFinal, rules } = req.body;

  const key = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      const created = await tx.answerKeyVersion.upsert({
        where: { shiftNumber_version: { shiftNumber, version } },
        create: { shiftNumber, version, isFinal: Boolean(isFinal), rules },
        update: { isFinal: Boolean(isFinal), rules },
      });

      await tx.outboxEvent.create({
        data: {
          aggregateType: "AnswerKey",
          aggregateId: created.id,
          eventType: "AnswerKeyPublished",
          payload: {
            _queue: QUEUES.KEY_REVISION_RESCORE,
            shiftNumber,
            version,
          },
        },
      });
      return created;
    },
  );

  await flushOutbox(prisma);
  res.status(201).json(key);
});

// 3. Candidate Result & Diff Inspection (Scenario 10)
app.get("/api/results/:applicantId", async (req, res) => {
  const result = await prisma.examResult.findUnique({
    where: { applicantId: req.params.applicantId },
  });
  if (!result) return res.status(404).json({ error: "Result not ready" });
  res.json(result);
});

app.listen(3003, () => console.log("Scoring Service running on :3003"));
