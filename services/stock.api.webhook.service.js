import crypto from "crypto";
import mongoose from "mongoose";
import StockApiClientModel from "../models/stock.api.client.model.js";
import StockApiWebhookDeliveryModel, { WEBHOOK_DELIVERY_STATUS as S } from "../models/stock.api.webhook.delivery.model.js";
import { AppError } from "../helpers/response.helper.js";
import { getLogger } from "../helpers/logger.helper.js";

const log = getLogger(import.meta.url);

/*
  Webhooks: Stock telling an API client that something it cares about changed.

    enqueue()   called by a service INSIDE its transaction: writes a PENDING
                delivery (outbox). No webhook configured = nothing written.
    worker      started from app.js. Claims due deliveries one at a time
                (atomic, so two processes never send the same one), POSTs,
                and records the answer.
    retry       1 min, 5 min, 30 min, 2 h after a failure, then FAILED. A
                person can press Retry at any time.

  What the client receives:

    POST <their url>
    Content-Type: application/json
    x-api-key: <the key they gave us>
    X-Wibro-Event: ISSUED
    X-Wibro-Delivery: <delivery id>         (same id on every retry)
    X-Wibro-Signature: sha256=<HMAC-SHA256 of the raw body, keyed with their key>

    { "event": "ISSUED", "deliveryId": "…", "sentAt": "…", "data": { …request… } }

  Any 2xx counts as delivered. data.sequence only grows, so the client keeps
  the highest per request and ignores anything older (a late retry).
*/

const RETRY_MINUTES = [1, 5, 30, 120];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const TIMEOUT_MS = 10_000;
const LEASE_MS = 60_000; // a claimed delivery is invisible this long, then free again if we crashed
const TICK_MS = 10_000;

const sign = (body, key) => `sha256=${crypto.createHmac("sha256", String(key)).update(body).digest("hex")}`;

export const isValidWebhookUrl = (url) => {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

/* ── Sending ─────────────────────────────────────────────────────────────── */

const post = async (url, key, delivery) => {
  const body = JSON.stringify({
    event: delivery.event,
    deliveryId: String(delivery._id),
    sentAt: new Date().toISOString(),
    data: delivery.payload,
  });
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Wibro-Stock-Webhook/1",
        "x-api-key": key,
        "X-Wibro-Event": delivery.event,
        "X-Wibro-Delivery": String(delivery._id),
        "X-Wibro-Signature": sign(body, key),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text().catch(() => "");
    return {
      ok: res.ok,
      statusCode: res.status,
      durationMs: Date.now() - started,
      error: res.ok ? "" : `HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`,
    };
  } catch (err) {
    const error = err?.name === "TimeoutError" ? `No answer within ${TIMEOUT_MS / 1000}s` : err?.cause?.code || err?.message || "Request failed";
    return { ok: false, statusCode: null, durationMs: Date.now() - started, error: String(error).slice(0, 300) };
  }
};

// Sends one claimed delivery and records the outcome.
const deliver = async (delivery) => {
  const client = await StockApiClientModel.findById(delivery.clientId).select("+webhook.key").lean();
  const hook = client?.webhook;
  const now = new Date();

  let result;
  if (!hook?.enabled || !hook.url || !hook.key) {
    result = { ok: false, statusCode: null, durationMs: 0, error: "Webhook is switched off or not set up for this client" };
  } else {
    result = await post(hook.url, hook.key, delivery);
  }

  const attempts = (delivery.attempts?.length || 0) + 1;
  const attempt = { at: now, statusCode: result.statusCode, durationMs: result.durationMs, error: result.error };
  const update = { $push: { attempts: attempt }, $set: { lastStatusCode: result.statusCode, lastError: result.error } };

  if (result.ok) {
    update.$set.status = S.DELIVERED;
    update.$set.deliveredAt = now;
  } else if (attempts >= MAX_ATTEMPTS || !hook?.enabled) {
    update.$set.status = S.FAILED;
  } else {
    update.$set.status = S.PENDING;
    update.$set.nextAttemptAt = new Date(now.getTime() + RETRY_MINUTES[attempts - 1] * 60_000);
  }
  await StockApiWebhookDeliveryModel.updateOne({ _id: delivery._id }, update);
  if (!result.ok) log.warn(`Webhook ${delivery.event} ${delivery.refNumber} to client ${delivery.clientId} failed (try ${attempts}): ${result.error}`);
  return { ...result, attempts };
};

// Atomically takes the next due delivery, hiding it for LEASE_MS.
const claimNext = () =>
  StockApiWebhookDeliveryModel.findOneAndUpdate(
    { status: S.PENDING, nextAttemptAt: { $lte: new Date() } },
    { $set: { nextAttemptAt: new Date(Date.now() + LEASE_MS) } },
    { sort: { nextAttemptAt: 1, createdAt: 1 }, new: true }
  ).lean();

let running = false;
let kickTimer = null;

const runOnce = async () => {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 50; i++) {
      const next = await claimNext();
      if (!next) break;
      await deliver(next);
    }
  } catch (err) {
    log.error("Webhook worker failed", err);
  } finally {
    running = false;
  }
};

export const startWebhookWorker = () => {
  setInterval(runOnce, TICK_MS).unref();
  runOnce();
};

/* ── Public helpers ──────────────────────────────────────────────────────── */

export default class StockApiWebhookService {
  /*
    Queue a notice inside the caller's transaction. The worker cannot see it
    until the transaction commits, which is exactly right. Returns null when
    the client has no webhook switched on.
  */
  static async enqueue({ clientId, event, refType = "ITEM_REQUEST", refId = null, refNumber = "", payload }, session = null) {
    if (!clientId) return null;
    const client = await StockApiClientModel.findById(clientId).select("webhook").session(session).lean();
    if (!client?.webhook?.enabled || !client.webhook.url) return null;
    const [delivery] = await StockApiWebhookDeliveryModel.create([{ clientId, event, refType, refId, refNumber, payload }], { session });
    StockApiWebhookService.kick();
    return delivery;
  }

  // Run the worker soon: after the caller's transaction has had time to commit.
  static kick() {
    if (kickTimer) return;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      runOnce();
    }, 750);
    kickTimer.unref?.();
  }

  // Send again now: the latest delivery for a record, or one delivery by id.
  static async retry({ deliveryId, refId }) {
    let delivery;
    if (deliveryId) {
      if (!mongoose.isValidObjectId(deliveryId)) throw new AppError("Delivery not found", 404);
      delivery = await StockApiWebhookDeliveryModel.findById(deliveryId);
    } else {
      if (!mongoose.isValidObjectId(refId)) throw new AppError("Nothing to retry", 404);
      delivery = await StockApiWebhookDeliveryModel.findOne({ refId }).sort({ createdAt: -1 });
    }
    if (!delivery) throw new AppError("Nothing to retry: no notice was ever queued for this", 404);
    if (delivery.status === S.DELIVERED) throw new AppError("Already delivered", 400);
    delivery.status = S.PENDING;
    delivery.nextAttemptAt = new Date();
    await delivery.save();
    StockApiWebhookService.kick();
    return delivery.toObject();
  }

  // A test call, sent right away so the admin sees the answer on the spot.
  static async sendTest(clientId) {
    const client = await StockApiClientModel.findById(clientId).select("webhook name").lean();
    if (!client) throw new AppError("API client not found", 404);
    if (!client.webhook?.url) throw new AppError("Save a webhook URL and key first", 400);
    const delivery = await StockApiWebhookDeliveryModel.create({
      clientId,
      event: "TEST",
      refType: "TEST",
      payload: { message: "Test from Wibro Stock. If you can read this, the webhook works.", client: client.name },
      // Not picked up by the worker: sent below, and never retried.
      status: S.FAILED,
    });
    const result = await deliver({ ...delivery.toObject(), attempts: new Array(MAX_ATTEMPTS - 1).fill({}) });
    return { ok: result.ok, statusCode: result.statusCode, durationMs: result.durationMs, error: result.error };
  }

  // The latest delivery per record, for the "NOC synced / failed" badge on lists.
  static async latestByRef(refIds) {
    const ids = (refIds || []).filter(Boolean).map((id) => new mongoose.Types.ObjectId(String(id)));
    if (!ids.length) return new Map();
    const rows = await StockApiWebhookDeliveryModel.aggregate([
      { $match: { refId: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$refId",
          status: { $first: "$status" },
          event: { $first: "$event" },
          lastError: { $first: "$lastError" },
          attempts: { $first: { $size: "$attempts" } },
          at: { $first: "$updatedAt" },
          deliveryId: { $first: "$_id" },
        },
      },
    ]);
    return new Map(rows.map((r) => [String(r._id), { ...r, _id: undefined }]));
  }

  static async listForClient(clientId, { skip = 0, limit = 20 } = {}) {
    const filter = { clientId: new mongoose.Types.ObjectId(String(clientId)) };
    const [data, total] = await Promise.all([
      StockApiWebhookDeliveryModel.find(filter).select("-payload").sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      StockApiWebhookDeliveryModel.countDocuments(filter),
    ]);
    return { data, total };
  }
}
