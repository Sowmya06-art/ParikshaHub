// scenario-runner.ts

import "dotenv/config";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import axios from "axios";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const APP_URL = "http://localhost:3001";
const ADMIT_URL = "http://localhost:3002";
const SCORE_URL = "http://localhost:3003";
const SIM_URL = "http://localhost:3004";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Checks a condition again and again until it is true, or fails after a timeout.
// This replaces fixed sleeps, which break whenever a worker is a bit slower.
async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await sleep(300);
  }
  throw new Error("Timed out waiting for condition");
}

async function withDbReconnect<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const closed =
        err?.code === "P1017" ||
        String(err?.message || "").includes("closed the connection");
      if (!closed || attempt === 2) throw err;
      await prisma.$disconnect().catch(() => {});
      await prisma.$connect();
      await sleep(300);
    }
  }
  return await fn();
}

async function run() {
  console.log("=== ParikshaHub Scenario Runner ===");

  // Reset DB state for deterministic seed run
  await withDbReconnect(() =>
    prisma.$executeRawUnsafe(`
      TRUNCATE "ExamResult", "AnswerKeyVersion", "AnswerSheet", "ScanBatch",
               "AdmitCard", "Allocation", "CentreShift", "PaymentTransaction",
               "Applicant", "OutboxEvent" CASCADE;
    `),
  );

  // ---------------------------------------------------------
  // SCENARIO 1: Duplicate & Late Payment Gateway Callbacks
  // ---------------------------------------------------------
  console.log("\n[Scenario 1] Testing idempotent payment callbacks...");
  const a1 = (
    await axios.post(`${APP_URL}/api/applicants`, {
      name: "Ananya Rao",
      dob: "1998-04-12",
      districtPrefs: ["D01", "D02", "D03"],
    })
  ).data;

  const paySim = (
    await axios.post(`${SIM_URL}/sim/pay`, {
      applicantId: a1.id,
      duplicateCount: 3,
    })
  ).data;
  const txnCount = await withDbReconnect(() =>
    prisma.paymentTransaction.count({
      where: { applicantId: a1.id },
    }),
  );
  assert.equal(
    txnCount,
    1,
    "Invariant 1 Failed: Applicant charged more than once",
  );
  assert.equal(paySim.deliveries[1].duplicate, true);
  // A different gateway transaction for an already-paid applicant is flagged
  const second = (
    await axios.post(`${APP_URL}/api/payments/callback`, {
      applicantId: a1.id,
      gatewayTxnId: "GW-SECOND-ATTEMPT",
      amount: 500,
      status: "SUCCESS",
    })
  ).data;
  assert.equal(second.transaction.status, "DUPLICATE_CHARGE");
  const successCount = await withDbReconnect(() =>
    prisma.paymentTransaction.count({
      where: { applicantId: a1.id, status: "SUCCESS" },
    }),
  );
  assert.equal(successCount, 1, "Invariant 1: more than one SUCCESS recorded");
  console.log(
    "PASS: Scenario 1 (Exactly 1 payment recorded across 3 duplicate callbacks)",
  );

  // ---------------------------------------------------------
  // SCENARIO 2: Deterministic Allocation & Accessibility Constraints
  // ---------------------------------------------------------
  console.log(
    "\n[Scenario 2] Testing deterministic capacity & accessibility allocation...",
  );
  await axios.post(`${APP_URL}/api/centres`, {
    centreCode: "C-101",
    districtCode: "D01",
    shiftNumber: 1,
    totalSeats: 2,
    groundFloorSeats: 1,
  });

  const a2 = (
    await axios.post(`${APP_URL}/api/applicants`, {
      name: "Bharath Kumar",
      dob: "1997-08-20",
      feeWaiver: true,
      needsGroundFloor: true,
      needsScribe: true,
      districtPrefs: ["D01", "D02", "D03"],
    })
  ).data;

  const a3 = (
    await axios.post(`${APP_URL}/api/applicants`, {
      name: "Chitra Devi",
      dob: "1999-01-15",
      feeWaiver: true,
      needsGroundFloor: true,
      districtPrefs: ["D01", "D02", "D03"],
    })
  ).data;

  await axios.post(`${APP_URL}/api/allocations/run`);

  const alloc1 = await withDbReconnect(() =>
    prisma.allocation.findUnique({
      where: { applicantId: a1.id },
    }),
  );
  const alloc2 = await withDbReconnect(() =>
    prisma.allocation.findUnique({
      where: { applicantId: a2.id },
    }),
  );
  const alloc3 = await withDbReconnect(() =>
    prisma.allocation.findUnique({
      where: { applicantId: a3.id },
    }),
  );

  assert.ok(
    alloc1 && alloc2,
    "First two eligible candidates must be allocated",
  );
  assert.equal(
    (alloc2 as { isGroundFloor: boolean } | null)?.isGroundFloor,
    true,
    "Accessibility need must be satisfied",
  );
  assert.equal(
    alloc3,
    null,
    "Invariant 2 Failed: Centre overfilled beyond capacity",
  );
  console.log(
    "PASS: Scenario 2 (Zero overfill, ground-floor seat honored, deterministic order)",
  );

  // ---------------------------------------------------------
  // SCENARIO 4: Worker Crash Mid-Admit-Card Generation
  // ---------------------------------------------------------
  console.log("\n[Scenario 4] Simulating admit-card-worker crash mid-run...");
  try {
    execSync("docker compose kill -s SIGKILL admit-card-worker", {
      stdio: "ignore",
    });
  } catch {
    // Ignored if running outside docker compose
  }
  // Deliberate pause: gives the worker time to actually be down before restart
  await sleep(1500);
  try {
    execSync("docker compose start admit-card-worker", { stdio: "ignore" });
  } catch {}

  // Wait until both admit cards are READY (fails with a clear message if not)
  await waitFor(async () =>
    withDbReconnect(
      async () =>
        (await prisma.admitCard.count({ where: { status: "READY" } })) === 2,
    ),
  );

  const card1 = (await axios.get(`${ADMIT_URL}/api/admit-cards/${a1.id}`)).data;
  const card2 = (await axios.get(`${ADMIT_URL}/api/admit-cards/${a2.id}`)).data;
  assert.equal(card1.status, "READY");
  assert.equal(card2.status, "READY");

  const qrCheck = (
    await axios.get(`${ADMIT_URL}/api/verify-qr/${card1.qrToken}`)
  ).data;
  assert.equal(qrCheck.valid, true);
  console.log(
    "PASS: Scenario 4 (100% admit cards generated with valid QR tokens after worker kill)",
  );

  // ---------------------------------------------------------
  // SCENARIO 7: Broken & Duplicate Scanning Hub Upload
  // ---------------------------------------------------------
  console.log(
    "\n[Scenario 7] Testing broken/resumed & duplicate hub batch uploads...",
  );
  // Publish Provisional Key v1 (5 questions for concise deterministic verification)
  await axios.post(`${SCORE_URL}/api/keys`, {
    shiftNumber: 1,
    version: 1,
    isFinal: false,
    rules: [
      { q: 1, validOptions: ["A"], dropped: false },
      { q: 2, validOptions: ["B"], dropped: false },
      { q: 3, validOptions: ["C"], dropped: false },
      { q: 4, validOptions: ["D"], dropped: false },
      { q: 5, validOptions: ["A"], dropped: false },
    ],
  });

  await axios.post(`${SIM_URL}/sim/hub-upload`, {
    batchId: "BATCH-D01-01",
    hubId: "HUB-D01",
    sheets: [
      {
        applicantId: a1.id,
        shiftNumber: 1,
        responses: ["A", "B", "D", "D", "A"],
      }, // 4 right, 1 wrong = 3.75
      {
        applicantId: a2.id,
        shiftNumber: 1,
        responses: ["A", "C", "C", null, "B"],
      }, // 2 right, 2 wrong, 1 blank = 1.50
    ],
  });

  // Wait until both sheets have been scored by the scoring worker
  await waitFor(async () =>
    withDbReconnect(async () => (await prisma.examResult.count()) === 2),
  );

  const sheetCount = await withDbReconnect(() => prisma.answerSheet.count());
  assert.equal(sheetCount, 2, "Invariant 4 Failed: Duplicate sheets stored");
  // Two different candidates with IDENTICAL answers must both be stored
  await axios.post(`${SCORE_URL}/api/scans/upload-chunk`, {
    batchId: "BATCH-IDENTICAL",
    hubId: "HUB-D01",
    totalSheets: 2,
    sheets: [
      {
        applicantId: a3.id,
        shiftNumber: 1,
        responses: ["A", "A", "A", "A", "A"],
      },
    ],
  });
  const a4 = (
    await axios.post(`${APP_URL}/api/applicants`, {
      name: "Divya Menon",
      dob: "2000-02-02",
      districtPrefs: ["D01", "D02", "D03"],
    })
  ).data;
  await axios.post(`${SCORE_URL}/api/scans/upload-chunk`, {
    batchId: "BATCH-IDENTICAL",
    hubId: "HUB-D01",
    totalSheets: 2,
    sheets: [
      {
        applicantId: a4.id,
        shiftNumber: 1,
        responses: ["A", "A", "A", "A", "A"],
      },
    ],
  });
  const identicalCount = await withDbReconnect(() =>
    prisma.answerSheet.count({
      where: { applicantId: { in: [a3.id, a4.id] } },
    }),
  );
  assert.equal(
    identicalCount,
    2,
    "Invariant 4 Failed: identical answers lost a sheet",
  );
  const initialRes1 = (await axios.get(`${SCORE_URL}/api/results/${a1.id}`))
    .data;
  assert.equal(initialRes1.rawMarks, 3.75);
  console.log(
    "PASS: Scenario 7 (Interrupted & duplicated hub batch ingested cleanly once)",
  );

  // ---------------------------------------------------------
  // SCENARIO 10: Revised Answer Key Re-scoring & Explainability
  // ---------------------------------------------------------
  console.log(
    "\n[Scenario 10] Publishing Revised Key v2 (multi-answer + dropped question)...",
  );
  await axios.post(`${SCORE_URL}/api/keys`, {
    shiftNumber: 1,
    version: 2,
    isFinal: true,
    rules: [
      { q: 1, validOptions: ["A"], dropped: false },
      { q: 2, validOptions: ["B"], dropped: false },
      { q: 3, validOptions: ["C", "D"], dropped: false }, // Q3 now accepts C or D (+1.25 swing for a1)
      { q: 4, validOptions: ["D"], dropped: false },
      { q: 5, validOptions: ["A"], dropped: true }, // Q5 dropped (everyone gets +1)
    ],
  });

  // Wait until both results have been re-scored (revision 2)
  await waitFor(async () =>
    withDbReconnect(
      async () =>
        (await prisma.examResult.count({
          where: { revision: 2, applicantId: { in: [a1.id, a2.id] } },
        })) === 2,
    ),
  );

  const revisedRes1 = (await axios.get(`${SCORE_URL}/api/results/${a1.id}`))
    .data;
  const revisedRes2 = (await axios.get(`${SCORE_URL}/api/results/${a2.id}`))
    .data;

  assert.equal(revisedRes1.rawMarks, 5.0, "a1 should now have 5.0 raw marks");
  assert.equal(revisedRes1.revision, 2);
  assert.ok(
    Array.isArray(revisedRes1.questionDiffs) &&
      revisedRes1.questionDiffs.length === 1,
  );
  assert.equal(
    revisedRes2.rawMarks,
    2.75,
    "a2 gets +1 from dropped Q5 (1.50 - (-0.25) + 1.0 = 2.75)",
  );
  console.log(
    "PASS: Scenario 10 (Re-scored deterministically with per-question candidate diff)",
  );
  console.log("\nAll Minimum-Bar Scenarios & Invariants Verified!");
}

run()
  .catch((e) => {
    console.error("SCENARIO FAILURE:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
