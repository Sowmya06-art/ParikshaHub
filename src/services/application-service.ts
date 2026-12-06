// application-service.ts

import express from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import { v4 as uuid } from "uuid";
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
app.use(express.json());
const prisma = new PrismaClient();

// Background outbox relay
setInterval(() => flushOutbox(prisma).catch(console.error), 500);

// 1. Register Applicant
app.post("/api/applicants", async (req, res) => {
  try {
    const {
      name,
      dob,
      feeWaiver,
      needsGroundFloor,
      needsScribe,
      districtPrefs,
      photoKey,
    } = req.body;
    const applicant = await prisma.applicant.create({
      data: {
        name,
        dob: new Date(dob),
        feeWaiver: Boolean(feeWaiver),
        needsGroundFloor: Boolean(needsGroundFloor || needsScribe),
        needsScribe: Boolean(needsScribe),
        districtPrefs: Array.isArray(districtPrefs)
          ? districtPrefs
          : ["D01", "D02", "D03"],
        photoKey: photoKey || "photos/default.jpg",
        paymentStatus: feeWaiver ? "WAIVED" : "PENDING",
      },
    });
    res.status(201).json(applicant);
  } catch (err: any) {
    console.error("Error creating applicant:", err);
    res.status(400).json({ error: err?.message || "Invalid applicant data" });
  }
});

// 2. Idempotent Payment Gateway Callback (Scenario 1)
app.post("/api/payments/callback", async (req, res) => {
  const { applicantId, gatewayTxnId, amount, status } = req.body;

  if (!applicantId || !gatewayTxnId) {
    return res
      .status(400)
      .json({ error: "applicantId and gatewayTxnId required" });
  }

  try {
    const result = await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // 1. Same gateway transaction delivered again? Acknowledge, do nothing.
        const same = await tx.paymentTransaction.findUnique({
          where: { gatewayTxnId },
        });
        if (same) return { duplicate: true, transaction: same };

        // 2. Lock this applicant's row so simultaneous callbacks wait in line.
        await tx.$queryRaw`SELECT id FROM "Applicant" WHERE id = ${applicantId} FOR UPDATE`;
        const applicant = await tx.applicant.findUnique({
          where: { id: applicantId },
        });
        if (!applicant) return { notFound: true };

        // 3. A different successful payment for someone who already paid is
        //    recorded as DUPLICATE_CHARGE (to be refunded), never dropped.
        let finalStatus = status;
        if (status === "SUCCESS" && applicant.paymentStatus === "PAID") {
          finalStatus = "DUPLICATE_CHARGE";
        }

        const txn = await tx.paymentTransaction.create({
          data: { applicantId, gatewayTxnId, amount, status: finalStatus },
        });

        if (finalStatus === "SUCCESS") {
          await tx.applicant.update({
            where: { id: applicantId },
            data: { paymentStatus: "PAID" },
          });
        }
        return { duplicate: false, transaction: txn };
      },
    );

    if ("notFound" in result) {
      return res.status(404).json({ error: "Unknown applicant" });
    }
    res.status(200).json(result);
  } catch (err: any) {
    // Two identical callbacks hit at the same instant and one lost the race
    if (err.code === "P2002") {
      return res.status(200).json({ duplicate: true });
    }
    console.error("Payment callback failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// 3. Seed Centres (idempotent upsert so repeated UI clicks don't trigger P2002)
app.post("/api/centres", async (req, res) => {
  try {
    const {
      centreCode,
      districtCode,
      shiftNumber = 1,
      totalSeats,
      groundFloorSeats = 0,
    } = req.body;

    const shiftNum = Number(shiftNumber);
    const total = Number(totalSeats);
    const ground = Number(groundFloorSeats);

    const existing = await prisma.centreShift.findFirst({
      where: { centreCode, shiftNumber: shiftNum },
    });

    const centre = existing
      ? await prisma.centreShift.update({
          where: { id: existing.id },
          data: {
            districtCode,
            totalSeats: total,
            groundFloorSeats: ground,
          },
        })
      : await prisma.centreShift.create({
          data: {
            centreCode,
            districtCode,
            shiftNumber: shiftNum,
            totalSeats: total,
            groundFloorSeats: ground,
          },
        });

    res.status(201).json(centre);
  } catch (err: any) {
    console.error("Error creating/updating centre:", err);
    res.status(400).json({ error: err?.message || "Failed to save centre" });
  }
});

// 4. Deterministic Seat Allocation Engine (Scenario 2)
app.post("/api/allocations/run", async (_req, res) => {
  try {
    // Deterministic ordering: application timestamp, then UUID tie-breaker
    const eligibleApplicants = await prisma.applicant.findMany({
      where: {
        paymentStatus: { in: ["PAID", "WAIVED"] },
        allocation: null,
      },
      orderBy: [{ appliedAt: "asc" }, { id: "asc" }],
    });

    let allocatedCount = 0;

    for (const applicant of eligibleApplicants) {
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // Re-check inside transaction for concurrency safety
        const alreadyAllocated = await tx.allocation.findUnique({
          where: { applicantId: applicant.id },
        });
        if (alreadyAllocated) return;

        // Search candidate's 3 preferred districts in order, falling back to any open centre
        const searchDistricts = [...applicant.districtPrefs, "*"];
        let chosenCentreShift: any = null;

        for (const dist of searchDistricts) {
          const candidates: any[] =
            dist === "*"
              ? await tx.$queryRaw`
                SELECT * FROM "CentreShift"
                WHERE "isCancelled" = false AND "allocatedTotal" < "totalSeats"
                ORDER BY "centreCode" ASC, "shiftNumber" ASC
                FOR UPDATE
              `
              : await tx.$queryRaw`
                SELECT * FROM "CentreShift"
                WHERE "districtCode" = ${dist} AND "isCancelled" = false AND "allocatedTotal" < "totalSeats"
                ORDER BY "centreCode" ASC, "shiftNumber" ASC
                FOR UPDATE
              `;

          for (const cs of candidates) {
            if (
              applicant.needsGroundFloor &&
              cs.allocatedGround >= cs.groundFloorSeats
            ) {
              continue;
            }
            chosenCentreShift = cs;
            break;
          }
          if (chosenCentreShift) break;
        }

        if (!chosenCentreShift) return; // Unallocated if global capacity exhausted

        const seatNumber = chosenCentreShift.allocatedTotal + 1;

        await tx.centreShift.update({
          where: { id: chosenCentreShift.id },
          data: {
            allocatedTotal: { increment: 1 },
            allocatedGround: applicant.needsGroundFloor
              ? { increment: 1 }
              : undefined,
          },
        });

        const allocation = await tx.allocation.create({
          data: {
            applicantId: applicant.id,
            centreShiftId: chosenCentreShift.id,
            seatNumber,
            isGroundFloor: applicant.needsGroundFloor,
            hasScribe: applicant.needsScribe,
          },
        });

        const qrToken = uuid();
        await tx.admitCard.create({
          data: {
            applicantId: applicant.id,
            status: "QUEUED",
            qrToken,
          },
        });

        await tx.outboxEvent.create({
          data: {
            aggregateType: "Allocation",
            aggregateId: allocation.id,
            eventType: "SeatAllocated",
            payload: {
              _queue: QUEUES.ADMIT_CARD_GEN,
              applicantId: applicant.id,
              allocationId: allocation.id,
              qrToken,
            },
          },
        });

        allocatedCount++;
      });
    }

    await flushOutbox(prisma);
    res.json({
      processed: eligibleApplicants.length,
      allocated: allocatedCount,
    });
  } catch (err: any) {
    console.error("Error running allocation:", err);
    res.status(500).json({ error: err?.message || "Allocation failed" });
  }
});

app.listen(3001, () => console.log("Application Service running on :3001"));
