import net from "net";
import { runWithActor } from "../helpers/request.context.js";
import { hashApiKey, keyLabel } from "../helpers/api.key.helper.js";
import { getLogger } from "../helpers/logger.helper.js";
import StockApiKeyModel from "../models/stock.api.key.model.js";
import StockApiClientModel from "../models/stock.api.client.model.js";
import StockApiRequestLogModel from "../models/stock.api.request.log.model.js";
import { API_CLIENT_STATUS, API_KEY_ENV, API_BRANCH_SCOPE } from "../constants/stock.enums.js";

const log = getLogger(import.meta.url);

/*
  Guards the public API (routes/public.api.routes.js). Per request:

    logApiRequest       writes one api_request_logs row after the response
    authenticateApiKey  key -> client; refuses revoked / expired / suspended /
                        wrong IP / over the rate limit; sets the actor
    requireApiScope     the client holds module:action (and TEST keys only READ)

  The key comes as `Authorization: Bearer wib_...` or `x-api-key: wib_...`.

  Answers use the app's normal envelope { success: false, message } plus a
  stable `code` a partner's program can branch on. The message may be reworded.
*/

const deny = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/* ── Caller IP ───────────────────────────────────────────────────────────────
   Behind a reverse proxy (nginx) the socket address is the proxy's own, so the
   IP allowlist would see 127.0.0.1 for everyone. Set PUBLIC_API_TRUST_PROXY=true
   on a server that sits behind one: the RIGHTMOST X-Forwarded-For entry is then
   used, the one the proxy itself appended, which a caller cannot forge. Left
   unset, the header is ignored entirely, because without a proxy in front
   anyone could send it. */
const TRUST_PROXY = String(process.env.PUBLIC_API_TRUST_PROXY || "").toLowerCase() === "true";

const normaliseIp = (ip) => String(ip || "").trim().replace(/^::ffff:/, "");

export const callerIp = (req) => {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (forwarded.length) return normaliseIp(forwarded[forwarded.length - 1]);
  }
  return normaliseIp(req.socket?.remoteAddress);
};

export const isValidIp = (ip) => net.isIP(normaliseIp(ip)) !== 0;
export { normaliseIp };

/* ── Key lookup cache ────────────────────────────────────────────────────────
   Two reads (key + client) on every call add up for a busy partner. Cached for
   30 s, and dropped on every admin change (invalidateApiKeyCache), so a revoke
   or a permission change takes effect on the next request. Unknown keys are
   not cached: a flood of random keys would only fill the map. */
const CACHE_TTL_MS = 30_000;
const keyCache = new Map(); // hash -> { key, client, expiresAt }

export const invalidateApiKeyCache = () => keyCache.clear();

const lookupKey = async (hash) => {
  const hit = keyCache.get(hash);
  if (hit && hit.expiresAt > Date.now()) return hit;

  const key = await StockApiKeyModel.findOne({ keyHash: hash }).lean();
  if (!key) return null;
  const client = await StockApiClientModel.findById(key.clientId).lean();
  if (!client) return null;

  const entry = { key, client, expiresAt: Date.now() + CACHE_TTL_MS };
  keyCache.set(hash, entry);
  return entry;
};

/* ── Rate limit ──────────────────────────────────────────────────────────────
   Fixed one-minute window per key, in memory. Right for the single pm2
   process this runs as; a cluster would need a shared store (Redis). */
const windows = new Map(); // keyId -> { windowStart, count }

setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [id, w] of windows) if (w.windowStart < cutoff) windows.delete(id);
}, 60_000).unref();

const takeToken = (keyId, limit) => {
  const now = Date.now();
  const windowStart = now - (now % 60_000);
  let w = windows.get(keyId);
  if (!w || w.windowStart !== windowStart) {
    w = { windowStart, count: 0 };
    windows.set(keyId, w);
  }
  w.count += 1;
  return { allowed: w.count <= limit, remaining: Math.max(0, limit - w.count), resetAt: windowStart + 60_000 };
};

/* ── Last used ───────────────────────────────────────────────────────────────
   At most one write a minute per key; "last used 2 min ago" needs no more.
   Written on the raw collection so the stamp plugin does not record the API
   client as having EDITED its own key. */
const lastTouched = new Map(); // keyId -> ms

const touch = (key, client, ip) => {
  const id = String(key._id);
  const now = Date.now();
  if (now - (lastTouched.get(id) || 0) < 60_000) return;
  lastTouched.set(id, now);
  const at = new Date(now);
  Promise.all([
    StockApiKeyModel.collection.updateOne({ _id: key._id }, { $set: { lastUsedAt: at, lastUsedIp: ip } }),
    StockApiClientModel.collection.updateOne({ _id: client._id }, { $set: { lastUsedAt: at } }),
  ]).catch((err) => log.error("Failed to record API key use", err));
};

/* ── Request log ─────────────────────────────────────────────────────────── */

export function logApiRequest(req, res, next) {
  const started = Date.now();
  let errorMessage = "";

  // Capture the message of an error answer without changing what is sent.
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && body && typeof body.message === "string") errorMessage = body.message;
    return json(body);
  };

  res.on("finish", () => {
    StockApiRequestLogModel.create({
      clientId: req.apiClient?._id ?? null,
      keyId: req.apiKey?._id ?? null,
      keyLabel: keyLabel(req.apiKey),
      method: req.method,
      path: req.originalUrl.split("?")[0].slice(0, 300),
      statusCode: res.statusCode,
      durationMs: Date.now() - started,
      ip: callerIp(req),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
      error: errorMessage.slice(0, 500),
    }).catch((err) => log.error("Failed to write API request log", err));
  });

  next();
}

/* ── Authentication ──────────────────────────────────────────────────────── */

const readKey = (req) => {
  const auth = String(req.headers.authorization || "");
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return String(req.headers["x-api-key"] || "").trim();
};

export async function authenticateApiKey(req, res, next) {
  try {
    const plain = readKey(req);
    if (!plain) {
      return deny(res, 401, "API_KEY_MISSING", "Send your API key as 'Authorization: Bearer <key>'.");
    }

    const found = await lookupKey(hashApiKey(plain));
    if (!found) return deny(res, 401, "API_KEY_INVALID", "This API key is not valid.");

    const { key, client } = found;
    // Known from here on, so the log row names them even when refused below.
    req.apiKey = key;
    req.apiClient = client;

    if (key.revokedAt) return deny(res, 401, "API_KEY_REVOKED", "This API key has been revoked.");
    if (key.expiresAt && new Date(key.expiresAt) <= new Date()) {
      return deny(res, 401, "API_KEY_EXPIRED", "This API key has expired. Ask for a new one.");
    }
    if (client.status !== API_CLIENT_STATUS.ACTIVE) {
      return deny(res, 403, "CLIENT_SUSPENDED", "API access for this client is suspended.");
    }

    const ip = callerIp(req);
    if (client.ipAllowlist?.length && !client.ipAllowlist.map(normaliseIp).includes(ip)) {
      return deny(res, 403, "IP_NOT_ALLOWED", `Requests from ${ip || "this address"} are not allowed for this key.`);
    }

    const limit = client.rateLimitPerMin || 60;
    const rate = takeToken(String(key._id), limit);
    res.set("X-RateLimit-Limit", String(limit));
    res.set("X-RateLimit-Remaining", String(rate.remaining));
    res.set("X-RateLimit-Reset", String(Math.ceil(rate.resetAt / 1000)));
    if (!rate.allowed) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000))));
      return deny(res, 429, "RATE_LIMITED", "Too many requests. Retry after the seconds in the Retry-After header.");
    }

    touch(key, client, ip);

    /* The actor every write is stamped with. Shaped like req.user so the
       existing services, the actor-stamp plugin and the audit trail take it
       as they are: History and Audit Log read "API: ABC Logistics (Production
       ••••k9zm)". userId is the client's id, since no HRMS user did this. */
    const actor = {
      _id: client._id,
      employeeCode: "API",
      name: `API: ${client.name} (${keyLabel(key)})`,
      email: client.contactEmail || "",
      phone: client.contactPhone || "",
      roleName: "API Client",
      branchId: null,
      isAdmin: false,
      ipAddress: ip,
      userAgent: String(req.headers["user-agent"] || ""),
    };
    req.user = actor;

    return runWithActor(actor, () => next());
  } catch (err) {
    log.error("Public API authentication failed", err);
    return deny(res, 500, "SERVER_ERROR", "Authentication failed");
  }
}

/* ── Permission ──────────────────────────────────────────────────────────── */

export const requireApiScope = (moduleKey, action) =>
  function apiScopeCheck(req, res, next) {
    const grant = (req.apiClient?.permissions || []).find((p) => p.module === moduleKey);
    if (!grant || !grant.actions.includes(action)) {
      return deny(res, 403, "PERMISSION_DENIED", `This key is not allowed to ${action} ${moduleKey}.`);
    }
    if (action !== "READ" && req.apiKey?.env === API_KEY_ENV.TEST) {
      return deny(res, 403, "TEST_KEY_READ_ONLY", "Test keys can only read. Use a live key to make changes.");
    }
    next();
  };

/* Branch ids this client is limited to, or null for every branch. */
export const allowedBranchIds = (req) => {
  const access = req.apiClient?.branchAccess;
  if (!access || access.scope !== API_BRANCH_SCOPE.SELECTED) return null;
  return (access.branchIds || []).map(String);
};
