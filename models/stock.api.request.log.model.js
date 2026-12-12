import mongoose from "mongoose";

const { Schema } = mongoose;

/*
  One call to the public API — API Clients → Usage, and API Logs.

  Written after the response has gone out, and never awaited: a slow log write
  must not slow the API. Rows delete themselves after 90 days (TTL index), so
  the collection cannot grow without limit.

  Calls with a missing or unknown key are logged too (clientId null): someone
  trying keys is exactly what an admin wants to see.
*/
export const API_LOG_RETENTION_DAYS = 90;

const apiRequestLogSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "api_clients", default: null },
    keyId: { type: Schema.Types.ObjectId, ref: "api_keys", default: null },
    keyLabel: { type: String, default: "" }, // "Production ••••k9zm" — survives the key being revoked
    method: { type: String, required: true },
    path: { type: String, required: true },
    statusCode: { type: Number, required: true },
    durationMs: { type: Number, default: 0 },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "" },
    error: { type: String, default: "" }, // the message a 4xx/5xx answered with
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

apiRequestLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: API_LOG_RETENTION_DAYS * 24 * 60 * 60 });
apiRequestLogSchema.index({ clientId: 1, createdAt: -1 });
apiRequestLogSchema.index({ statusCode: 1, createdAt: -1 });

const StockApiRequestLogModel = mongoose.model("api_request_logs", apiRequestLogSchema, "api_request_logs");

export default StockApiRequestLogModel;
