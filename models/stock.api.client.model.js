import mongoose from "mongoose";
import { actorStampPlugin } from "./plugins/actor.stamp.plugin.js";
import {
  API_CLIENT_TYPE,
  API_CLIENT_TYPE_ARRAY,
  API_CLIENT_STATUS,
  API_CLIENT_STATUS_ARRAY,
  API_BRANCH_SCOPE,
  API_BRANCH_SCOPE_ARRAY,
} from "../constants/stock.enums.js";

const { Schema } = mongoose;

/*
  Someone allowed to call the public API (/api/public/v1) — another company or
  one of our own systems. Administration → API Access → API Clients.

  Permissions live HERE, not on each key: a client holds several keys at once
  (live + test, or old + new while rotating), and every key of a client must
  be able to do the same things. Keys are in api_keys.
*/
const permissionSchema = new Schema(
  {
    module: { type: String, required: true, trim: true }, // a key of PUBLIC_API_MODULES
    actions: { type: [String], default: [] },            // READ / CREATE / UPDATE / DELETE
  },
  { _id: false }
);

const apiClientSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: API_CLIENT_TYPE_ARRAY, default: API_CLIENT_TYPE.EXTERNAL },
    status: { type: String, enum: API_CLIENT_STATUS_ARRAY, default: API_CLIENT_STATUS.ACTIVE },

    contactName: { type: String, trim: true, default: "" },
    contactEmail: { type: String, trim: true, default: "" },
    contactPhone: { type: String, trim: true, default: "" },
    notes: { type: String, trim: true, default: "" },

    permissions: { type: [permissionSchema], default: [] },

    // Which branches' data the client sees. ALL = no limit.
    branchAccess: {
      scope: { type: String, enum: API_BRANCH_SCOPE_ARRAY, default: API_BRANCH_SCOPE.ALL },
      branchIds: [{ type: Schema.Types.ObjectId, ref: "branches" }],
    },

    // Empty = any IP. Exact addresses only (no CIDR ranges yet).
    ipAllowlist: { type: [String], default: [] },

    // Per key, requests per minute.
    rateLimitPerMin: { type: Number, default: 60, min: 1, max: 1000 },

    lastUsedAt: { type: Date, default: null },

    /*
      Webhook: where WE tell the client about changes (an item request issued,
      closed, declined…). The client gives us a URL and a key of its own; the
      key goes back to them on every call as x-api-key and signs the body.
      Unlike our keys it cannot be stored as a hash, because we have to send
      it, so it is never selected by default and never returned to a screen
      (only its last 4).
    */
    webhook: {
      url: { type: String, trim: true, default: "" },
      key: { type: String, default: "", select: false },
      keyLast4: { type: String, default: "" },
      enabled: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);

apiClientSchema.index({ status: 1, type: 1 });
apiClientSchema.index({ name: 1 });

apiClientSchema.plugin(actorStampPlugin);

const StockApiClientModel = mongoose.model("api_clients", apiClientSchema, "api_clients");

export default StockApiClientModel;
