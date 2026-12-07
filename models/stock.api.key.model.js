import mongoose from "mongoose";
import { actorStampPlugin, actorSchema } from "./plugins/actor.stamp.plugin.js";
import { API_KEY_ENV, API_KEY_ENV_ARRAY } from "../constants/stock.enums.js";

const { Schema } = mongoose;

/*
  One API key of an API client.

  The key itself is NEVER stored — only its SHA-256 hash. It is shown once, at
  the moment it is generated; after that nobody (admin included) can read it
  back, and a leaked database leaks no usable key. SHA-256 rather than bcrypt
  because the key is 192 random bits, not a password a person chose: there is
  nothing to brute-force, and the lookup runs on every API request.

  `last4` is what the screens show to tell keys apart: wib_live_••••k9zm.
  A revoked key stays (revokedAt set) so its log rows still name it.
*/
const apiKeySchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "api_clients", required: true },
    name: { type: String, required: true, trim: true },
    env: { type: String, enum: API_KEY_ENV_ARRAY, default: API_KEY_ENV.LIVE },

    keyHash: { type: String, required: true, select: false },
    prefix: { type: String, required: true }, // wib_live_ / wib_test_
    last4: { type: String, required: true },

    expiresAt: { type: Date, default: null }, // null = never
    revokedAt: { type: Date, default: null },
    revokedBy: { type: actorSchema, default: null },
    revokeReason: { type: String, trim: true, default: "" },

    lastUsedAt: { type: Date, default: null },
    lastUsedIp: { type: String, default: "" },
  },
  { timestamps: true }
);

apiKeySchema.index({ keyHash: 1 }, { unique: true });
apiKeySchema.index({ clientId: 1, createdAt: -1 });

apiKeySchema.plugin(actorStampPlugin);

const StockApiKeyModel = mongoose.model("api_keys", apiKeySchema, "api_keys");

export default StockApiKeyModel;
