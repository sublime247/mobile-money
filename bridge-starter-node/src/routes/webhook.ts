import { Router, Request, Response } from "express";
import { verifyWebhookSignature } from "../middleware/verifySignature";
import { WebhookEvent, PaymentData } from "../types/webhook";
import { processedEvents } from "../services/processedEvents";
import logger from "../logger";

const router = Router();

/** Side effects for a single webhook event. Runs after the response is sent. */
function handleEvent(event: WebhookEvent<PaymentData>): void {
  switch (event.type) {
    case "payment.success":
      logger.info(
        {
          eventId: event.id,
          eventType: event.type,
          paymentId: event.data?.id,
          amount: event.data?.amount,
          status: event.data?.status,
        },
        "Payment succeeded",
      );
      break;

    case "payment.failed":
      logger.warn(
        {
          eventId: event.id,
          eventType: event.type,
          paymentId: event.data?.id,
          amount: event.data?.amount,
          status: event.data?.status,
        },
        "Payment failed",
      );
      break;

    default:
      logger.warn(
        { eventId: event.id, eventType: event.type },
        "Unhandled webhook event type",
      );
  }
}

router.post(
  "/webhook",
  verifyWebhookSignature,
  (req: Request, res: Response) => {
    const event = req.body as WebhookEvent<PaymentData>;

    if (!event?.id) {
      logger.warn({ body: event }, "Webhook rejected: missing event id");
      res.status(400).json({ error: "Missing event id" });
      return;
    }

    // Acknowledge promptly so the provider doesn't retry a slow response as
    // a failure; side effects run after the response, not before it.
    const isNew = processedEvents.markIfNew(event.id);
    res.status(200).json({ received: true, duplicate: !isNew });

    if (!isNew) {
      logger.info(
        { eventId: event.id, eventType: event.type },
        "Webhook duplicate skipped",
      );
      return;
    }

    try {
      handleEvent(event);
    } catch (error) {
      logger.error(
        { eventId: event.id, eventType: event.type, error },
        "Webhook event handler failed after acknowledgement",
      );
    }
  },
);

export default router;
