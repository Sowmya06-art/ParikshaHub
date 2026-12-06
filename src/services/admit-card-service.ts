import express from "express";
import { PrismaClient } from "@prisma/client";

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

app.get("/api/admit-cards/:applicantId", async (req, res) => {
  const card = await prisma.admitCard.findUnique({
    where: { applicantId: req.params.applicantId },
    include: {
      applicant: {
        include: { allocation: { include: { centreShift: true } } },
      },
    },
  });
  if (!card) return res.status(404).json({ error: "Not found" });
  res.json(card);
});

// Public QR verification endpoint (Invariant 8)
app.get("/api/verify-qr/:qrToken", async (req, res) => {
  const card = await prisma.admitCard.findUnique({
    where: { qrToken: req.params.qrToken },
    include: {
      applicant: {
        include: { allocation: { include: { centreShift: true } } },
      },
    },
  });
  if (!card || !card.isValid) {
    return res
      .status(400)
      .json({ valid: false, reason: "INVALID_OR_SUPERSEDED" });
  }
  res.json({
    valid: true,
    applicantName: card.applicant.name,
    centre: card.applicant.allocation?.centreShift.centreCode,
    shift: card.applicant.allocation?.centreShift.shiftNumber,
    seat: card.applicant.allocation?.seatNumber,
  });
});

app.listen(3002, () => console.log("Admit Card Service running on :3002"));
