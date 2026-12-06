import { prisma } from "../shared/db";
import { consume, QUEUES } from "../shared/broker";
import { uploadObject } from "../shared/s3";

console.log("Admit Card Worker listening...");

consume(QUEUES.ADMIT_CARD_GEN, async (event) => {
  const { applicantId, qrToken } = event.payload;

  const card = await prisma.admitCard.findUnique({
    where: { applicantId },
    include: {
      applicant: {
        include: { allocation: { include: { centreShift: true } } },
      },
    },
  });

  // Idempotency guard: already generated (or card gone) -> nothing to do.
  // Returning normally means the message is acknowledged.
  if (!card || card.status === "READY") return;

  const allocation = card.applicant.allocation;
  if (!allocation) {
    // Throwing means "retry me later with back-off"
    throw new Error(`No allocation found for applicant ${applicantId}`);
  }
  const cs = allocation.centreShift;

  const pdfContent = `%PDF-1.4
% ParikshaHub Official Admit Card
Candidate: ${card.applicant.name} (${applicantId})
Centre: ${cs.centreCode} | Shift: ${cs.shiftNumber} | Seat: ${allocation.seatNumber}
Ground Floor: ${allocation.isGroundFloor} | Scribe: ${allocation.hasScribe}
QR Verification Token: ${qrToken}
`;

  const s3Key = `admit-cards/${applicantId}-v${card.version}.pdf`;
  await uploadObject(s3Key, Buffer.from(pdfContent), "application/pdf");

  await prisma.admitCard.update({
    where: { applicantId },
    data: { status: "READY", pdfS3Key: s3Key },
  });
});
