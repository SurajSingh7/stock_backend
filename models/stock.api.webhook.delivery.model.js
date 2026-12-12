import mongoose from "mongoose";

const { Schema } = mongoose;

/*
  One webhook call we owe an API client: "REQ-2026-0042 changed, here is how it
  stands now".

  Written in the SAME transaction as the change it reports (an outbox), so a
  change is never saved without its notice, and a notice never goes out for a
  change that rolled back. The worker (services/stock.api.webhook.service.js)
  sends it after commit and retries on failure.

    PENDING    waiting to go (first try, or a retry at nextAttemptAt)
    DELIVERED  the client answered 2xx
    FAILED     every retry used up; a person can press Retry

  The payload is the request's FULL current state, plus `sequence`. A late
  retry can therefore never move the client backwards: the client keeps the
  highest sequence it has seen per request and ignores older ones.

  Kept 90 days, like the request log.
*/
export const WEBHOOK_DELIVERY_STATUS = { PENDING: "PENDING", DELIVERED: "DELIVERED", FAILED: "FAILED" };

const attemptSchema = new Schema(
  {
    at: { type: Date, required: true },
    statusCode: { type: Number, default: null },
    durationMs: { type: Number, default: 0 },
    error: { type: String, default: "" },
  },
  { _id: false }
);

const webhookDeliverySchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "api_clients", required: true },
    event: { type: String, required: true }, // ISSUED, LINE_CLOSED, SHORT_CLOSED, DECLINED, TEST
    // What it is about: an item request today.
    refType: { type: String, default: "ITEM_REQUEST" },
    refId: { type: Schema.Types.ObjectId, default: null },
    refNumber: { type: String, default: "" },
    payload: { type: Schema.Types.Mixed, required: true },

    status: { type: String, enum: Object.values(WEBHOOK_DELIVERY_STATUS), default: WEBHOOK_DELIVERY_STATUS.PENDING },
    attempts: { type: [attemptSchema], default: [] },
    nextAttemptAt: { type: Date, default: () => new Date() },
    deliveredAt: { type: Date, default: null },
    lastStatusCode: { type: Number, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

webhookDeliverySchema.index({ status: 1, nextAttemptAt: 1 });
webhookDeliverySchema.index({ clientId: 1, createdAt: -1 });
webhookDeliverySchema.index({ refId: 1, createdAt: -1 });
webhookDeliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

const StockApiWebhookDeliveryModel = mongoose.model("api_webhook_deliveries", webhookDeliverySchema, "api_webhook_deliveries");

export default StockApiWebhookDeliveryModel;
