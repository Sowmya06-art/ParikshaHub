import { PrismaClient } from "@prisma/client";
import { publishToQueue } from "./broker";

let flushing = false; // stops two flushes in this process overlapping

export async function flushOutbox(prisma: PrismaClient) {
  if (flushing) return;
  flushing = true;
  try {
    const pending = await prisma.outboxEvent.findMany({
      where: { published: false },
      orderBy: { createdAt: "asc" },
      take: 100,
    });

    for (const evt of pending) {
      try {
        const targetQueue = (evt.payload as any)._queue;
        if (targetQueue) {
          await publishToQueue(targetQueue, {
            eventId: evt.id,
            eventType: evt.eventType,
            version: evt.version,
            payload: evt.payload,
          });
        }
        // Marked published only AFTER RabbitMQ confirmed it has the message
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: { published: true },
        });
      } catch (err) {
        // Leave it unpublished; the next 500ms tick tries again
        console.error(`Outbox: failed to publish event ${evt.id}:`, err);
      }
    }
  } finally {
    flushing = false;
  }
}
