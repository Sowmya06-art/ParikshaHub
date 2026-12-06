import express from "express";
import axios from "axios";
import { v4 as uuid } from "uuid";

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

// Simulate Payment Gateway with timeout + duplicate webhook replay
app.post("/sim/pay", async (req, res) => {
  const { applicantId, duplicateCount = 2 } = req.body;
  const gatewayTxnId = `GW-${uuid()}`;

  const responses = [];
  for (let i = 0; i < duplicateCount; i++) {
    const r = await axios.post(
      "http://application-service:3001/api/payments/callback",
      {
        applicantId,
        gatewayTxnId,
        amount: 500,
        status: "SUCCESS",
      },
    );
    responses.push(r.data);
  }
  res.json({ gatewayTxnId, deliveries: responses });
});

// Simulate Hub Upload that drops halfway, resumes, and sends a duplicate batch
app.post("/sim/hub-upload", async (req, res) => {
  const { batchId, hubId, sheets } = req.body;
  const half = Math.ceil(sheets.length / 2);

  // Part 1: Drops halfway
  const part1 = await axios.post(
    "http://scoring-service:3003/api/scans/upload-chunk",
    {
      batchId,
      hubId,
      totalSheets: sheets.length,
      sheets: sheets.slice(0, half),
    },
  );

  // Part 2: Resumes with overlap (re-sends sheet 0 + second half)
  const part2 = await axios.post(
    "http://scoring-service:3003/api/scans/upload-chunk",
    {
      batchId,
      hubId,
      totalSheets: sheets.length,
      sheets: [sheets[0], ...sheets.slice(half)],
    },
  );

  // Part 3: Hub accidentally uploads entire batch a second time
  const duplicateBatch = await axios.post(
    "http://scoring-service:3003/api/scans/upload-chunk",
    {
      batchId,
      hubId,
      totalSheets: sheets.length,
      sheets,
    },
  );

  res.json({
    part1: part1.data,
    part2: part2.data,
    duplicateBatch: duplicateBatch.data,
  });
});

app.listen(3004, () => console.log("Simulators running on :3004"));
