import amqp, { ConfirmChannel, ChannelModel, ConsumeMessage } from "amqplib";

export const QUEUES = {
  ADMIT_CARD_GEN: "q.admit_card.generate",
  ADMIT_CARD_PRIORITY: "q.admit_card.priority",
  SCAN_BATCH_SCORE: "q.scoring.batch",
  KEY_REVISION_RESCORE: "q.scoring.rescore",
  DLQ: "q.dead_letter",
};

let connection: ChannelModel | undefined;
let channelPromise: Promise<ConfirmChannel> | undefined;

// Opens the connection once. Caching the promise (not the channel) stops two
// callers arriving at the same moment from opening two connections.
export function getChannel(): Promise<ConfirmChannel> {
  if (!channelPromise) {
    channelPromise = (async () => {
      connection = await amqp.connect(
        process.env.RABBITMQ_URL || "amqp://localhost:5672",
      );
      connection.on("error", (e) => console.error("Broker error:", e));
      // If RabbitMQ goes away, exit. Docker's "restart: unless-stopped"
      // starts a fresh process that reconnects cleanly.
      connection.on("close", () => {
        console.error(
          "Broker connection closed, exiting so Docker restarts us",
        );
        process.exit(1);
      });

      // A confirm channel makes RabbitMQ tell us "I have safely stored this".
      const ch = await connection.createConfirmChannel();

      await ch.assertQueue(QUEUES.DLQ, { durable: true });
      for (const q of Object.values(QUEUES)) {
        if (q === QUEUES.DLQ) continue;
        await ch.assertQueue(q, {
          durable: true,
          deadLetterExchange: "",
          deadLetterRoutingKey: QUEUES.DLQ,
        });
      }
      return ch;
    })();
    // If connecting failed, let the next call try again
    channelPromise.catch(() => {
      channelPromise = undefined;
    });
  }
  return channelPromise;
}

// Resolves only when RabbitMQ confirms it stored the message.
export async function publishToQueue(queue: string, message: object) {
  const ch = await getChannel();
  await new Promise<void>((resolve, reject) => {
    ch.sendToQueue(
      queue,
      Buffer.from(JSON.stringify(message)),
      { persistent: true },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

const MAX_ATTEMPTS = 5;

// Shared consumer for every worker:
//  - handler succeeds       -> ack (message is done)
//  - handler throws         -> wait 2s, 4s, 8s, 16s and try again
//  - still failing after 5  -> nack without requeue -> goes to the DLQ
export async function consume(
  queue: string,
  handler: (body: any) => Promise<void>,
) {
  const ch = await getChannel();
  await ch.prefetch(1); // take one message at a time

  await ch.consume(queue, async (msg: ConsumeMessage | null) => {
    if (!msg) return;
    try {
      await handler(JSON.parse(msg.content.toString()));
      ch.ack(msg);
    } catch (err) {
      const attempts =
        ((msg.properties.headers?.["x-attempts"] as number) ?? 0) + 1;
      console.error(
        `[${queue}] attempt ${attempts}/${MAX_ATTEMPTS} failed:`,
        err,
      );

      if (attempts >= MAX_ATTEMPTS) {
        ch.nack(msg, false, false); // false = do NOT requeue -> dead-letter queue
        return;
      }
      const delayMs = 1000 * 2 ** attempts;
      setTimeout(() => {
        // Put a fresh copy back (remembering the try count), then ack the original.
        // If the worker dies before this runs, the original is still unacked,
        // so RabbitMQ redelivers it. Nothing is lost.
        ch.sendToQueue(queue, msg.content, {
          persistent: true,
          headers: { "x-attempts": attempts },
        });
        ch.ack(msg);
      }, delayMs);
    }
  });
}
