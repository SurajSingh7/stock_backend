import crypto from "crypto";
import { API_KEY_ENV } from "../constants/stock.enums.js";

/*
  Public API keys look like   wib_live_8f3kQ2mZp7Lx9VbN4cR1tYwE6hJs0dK9zm

    wib_         ours: secret scanners (GitHub etc.) can be taught the pattern
    live_/test_  which kind, readable by whoever finds it
    32 chars     24 random bytes, base64url: 192 bits, nothing to guess

  Only the hash is stored (see stock.api.key.model.js).
*/
export const API_KEY_PREFIX = { [API_KEY_ENV.LIVE]: "wib_live_", [API_KEY_ENV.TEST]: "wib_test_" };

export const hashApiKey = (plain) => crypto.createHash("sha256").update(String(plain)).digest("hex");

export const generateApiKey = (env = API_KEY_ENV.LIVE) => {
  const prefix = API_KEY_PREFIX[env] || API_KEY_PREFIX[API_KEY_ENV.LIVE];
  const plain = `${prefix}${crypto.randomBytes(24).toString("base64url")}`;
  return { plain, hash: hashApiKey(plain), prefix, last4: plain.slice(-4) };
};

export const maskedKey = ({ prefix, last4 }) => `${prefix}••••${last4}`;

// A key's name and tail: how logs and the audit trail refer to it.
export const keyLabel = (key) => (key ? `${key.name} ••••${key.last4}` : "");
