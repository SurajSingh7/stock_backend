import mongoose from "mongoose";
import StockApiClientModel from "../models/stock.api.client.model.js";
import StockApiKeyModel from "../models/stock.api.key.model.js";
import StockApiRequestLogModel, { API_LOG_RETENTION_DAYS } from "../models/stock.api.request.log.model.js";
import StockBranchModel from "../models/stock.branch.model.js";
import StockAuditLogService from "./stock.audit.log.service.js";
import { AppError } from "../helpers/response.helper.js";
import { actorSnapshot } from "../models/plugins/actor.stamp.plugin.js";
import { generateApiKey, maskedKey, keyLabel } from "../helpers/api.key.helper.js";
import { invalidateApiKeyCache, isValidIp, normaliseIp } from "../middlewares/stock.public.api.middleware.js";
import { PUBLIC_API_MODULES, publicApiModule } from "../config/public.api.catalog.js";
import StockApiWebhookService, { isValidWebhookUrl } from "./stock.api.webhook.service.js";
import {
  API_CLIENT_TYPE_ARRAY,
  API_CLIENT_STATUS,
  API_CLIENT_STATUS_ARRAY,
  API_KEY_ENV,
  API_KEY_ENV_ARRAY,
  API_BRANCH_SCOPE,
  API_BRANCH_SCOPE_ARRAY,
} from "../constants/stock.enums.js";

/*
  Administration → API Access: API clients, their keys, and their request log.
  Admin only (requireAdmin on every route). Every change is written to the
  audit trail under entityType "api-clients", and drops the key cache so it
  takes effect on the very next API call.
*/

const ENTITY_TYPE = "api-clients";
// Two is enough to rotate without downtime (new key in, old key out) and few
// enough that nobody loses track of which key is where. Raise it here (and
// only here, since the screens read it from /catalog) if a client needs more.
const MAX_ACTIVE_KEYS = 2;
const EXPIRY_CHOICES = [30, 90, 180, 365]; // days; null = never
const TZ = "Asia/Kolkata";

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isActiveKey = (k, now = new Date()) => !k.revokedAt && (!k.expiresAt || new Date(k.expiresAt) > now);

const keyOut = (k) => ({
  _id: k._id,
  name: k.name,
  env: k.env,
  masked: maskedKey(k),
  last4: k.last4,
  expiresAt: k.expiresAt,
  revokedAt: k.revokedAt,
  revokedBy: k.revokedBy,
  revokeReason: k.revokeReason,
  lastUsedAt: k.lastUsedAt,
  lastUsedIp: k.lastUsedIp,
  createdAt: k.createdAt,
  createdBy: k.createdBy,
  state: k.revokedAt ? "REVOKED" : k.expiresAt && new Date(k.expiresAt) <= new Date() ? "EXPIRED" : "ACTIVE",
});

/* ── Input cleaning ──────────────────────────────────────────────────────────
   One function for create and update. On update only the fields sent are
   touched, so the Permissions tab can save permissions alone. */
const cleanPermissions = (list) => {
  if (!Array.isArray(list)) throw new AppError("permissions must be a list", 400);
  const out = [];
  for (const p of list) {
    const mod = publicApiModule(p?.module);
    if (!mod) throw new AppError(`"${p?.module}" is not part of the public API`, 400);
    const actions = [...new Set((p.actions || []).map((a) => String(a).toUpperCase()))];
    const bad = actions.find((a) => !mod.actions.includes(a));
    if (bad) throw new AppError(`${mod.label} does not support ${bad}`, 400);
    if (actions.length) out.push({ module: mod.key, actions });
  }
  return out;
};

const cleanBody = async (body, { partial }) => {
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("name")) {
    const name = String(body.name || "").trim();
    if (!name) throw new AppError("Client name is required", 400);
    if (name.length > 100) throw new AppError("Client name must be at most 100 characters", 400);
    out.name = name;
  }
  if (!partial || has("type")) {
    if (body.type !== undefined && !API_CLIENT_TYPE_ARRAY.includes(body.type)) {
      throw new AppError(`type must be one of: ${API_CLIENT_TYPE_ARRAY.join(", ")}`, 400);
    }
    if (body.type !== undefined) out.type = body.type;
  }
  for (const k of ["contactName", "contactPhone", "notes"]) {
    if (has(k)) out[k] = String(body[k] ?? "").trim().slice(0, 500);
  }
  if (has("contactEmail")) {
    const email = String(body.contactEmail ?? "").trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError("Contact email is not valid", 400);
    out.contactEmail = email;
  }
  if (has("permissions")) out.permissions = cleanPermissions(body.permissions);

  if (has("branchAccess")) {
    const scope = body.branchAccess?.scope || API_BRANCH_SCOPE.ALL;
    if (!API_BRANCH_SCOPE_ARRAY.includes(scope)) throw new AppError("Invalid branch access", 400);
    let branchIds = [];
    if (scope === API_BRANCH_SCOPE.SELECTED) {
      const ids = [...new Set((body.branchAccess.branchIds || []).map(String))];
      if (!ids.length) throw new AppError("Select at least one branch, or choose All branches", 400);
      if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError("Invalid branch selected", 400);
      const found = await StockBranchModel.countDocuments({ _id: { $in: ids }, isActive: true });
      if (found !== ids.length) throw new AppError("One of the selected branches no longer exists", 400);
      branchIds = ids;
    }
    out.branchAccess = { scope, branchIds };
  }

  if (has("ipAllowlist")) {
    if (!Array.isArray(body.ipAllowlist)) throw new AppError("ipAllowlist must be a list", 400);
    const ips = [...new Set(body.ipAllowlist.map(normaliseIp).filter(Boolean))];
    const bad = ips.find((ip) => !isValidIp(ip));
    if (bad) throw new AppError(`"${bad}" is not a valid IP address`, 400);
    if (ips.length > 50) throw new AppError("At most 50 IP addresses", 400);
    out.ipAllowlist = ips;
  }

  if (has("rateLimitPerMin")) {
    const n = Number(body.rateLimitPerMin);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new AppError("Rate limit must be a whole number from 1 to 1000", 400);
    out.rateLimitPerMin = n;
  }
  return out;
};

const assertNameFree = async (name, excludeId = null) => {
  const filter = { name: { $regex: `^${escapeRegex(name)}$`, $options: "i" } };
  if (excludeId) filter._id = { $ne: excludeId };
  if (await StockApiClientModel.exists(filter)) throw new AppError(`An API client named "${name}" already exists`, 409);
};

const loadClient = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError("API client not found", 404);
  const client = await StockApiClientModel.findById(id);
  if (!client) throw new AppError("API client not found", 404);
  return client;
};

const audit = (client, action, actor, { before = null, after = null, reason = "" } = {}) =>
  StockAuditLogService.recordAudit({ entityType: ENTITY_TYPE, entityId: client._id, action, actor, before, after, reason });

export default class StockApiClientService {
  // What the screens need to build their forms: the permission grid's rows,
  // the branch picker, and the expiry choices.
  static async catalog() {
    const branches = await StockBranchModel.find({ isActive: true }).select("_id name code").sort({ name: 1 }).lean();
    return {
      modules: PUBLIC_API_MODULES,
      branches,
      expiryChoices: EXPIRY_CHOICES,
      maxActiveKeys: MAX_ACTIVE_KEYS,
      logRetentionDays: API_LOG_RETENTION_DAYS,
    };
  }

  static async list({ search, type, status, skip, limit }) {
    const base = {};
    if (search) base.name = { $regex: escapeRegex(search), $options: "i" };
    if (type) base.type = type;
    const filter = { ...base, ...(status && { status }) };

    const [rows, total, statusCounts] = await Promise.all([
      StockApiClientModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      StockApiClientModel.countDocuments(filter),
      StockApiClientModel.aggregate([{ $match: base }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);

    const now = new Date();
    const keyCounts = await StockApiKeyModel.aggregate([
      {
        $match: {
          clientId: { $in: rows.map((r) => r._id) },
          revokedAt: null,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      },
      { $group: { _id: "$clientId", n: { $sum: 1 } } },
    ]);
    const keysBy = new Map(keyCounts.map((k) => [String(k._id), k.n]));

    const counts = { ALL: 0 };
    for (const s of API_CLIENT_STATUS_ARRAY) counts[s] = 0;
    for (const c of statusCounts) {
      counts[c._id] = c.n;
      counts.ALL += c.n;
    }

    return {
      data: rows.map((r) => ({
        ...r,
        activeKeys: keysBy.get(String(r._id)) || 0,
        moduleCount: (r.permissions || []).length,
      })),
      total,
      counts,
    };
  }

  static async getById(id) {
    const client = (await loadClient(id)).toObject();
    const keys = await StockApiKeyModel.find({ clientId: client._id }).sort({ createdAt: -1 }).lean();
    const branches = client.branchAccess?.branchIds?.length
      ? await StockBranchModel.find({ _id: { $in: client.branchAccess.branchIds } }).select("_id name code").lean()
      : [];
    return { ...client, keys: keys.map(keyOut), branchNames: branches };
  }

  static async create(body, actor) {
    const data = await cleanBody(body, { partial: false });
    await assertNameFree(data.name);
    const client = await StockApiClientModel.create(data);
    await audit(client, "CREATE", actor, { after: client.toObject() });
    return client;
  }

  static async update(id, body, actor) {
    const client = await loadClient(id);
    const data = await cleanBody(body, { partial: true });
    if (data.name) await assertNameFree(data.name, client._id);
    const before = client.toObject();
    if (body.webhook !== undefined) data.webhook = await StockApiClientService._cleanWebhook(client._id, body.webhook);
    client.set(data);
    await client.save();
    invalidateApiKeyCache();
    // The client's webhook key must never reach the audit trail or a screen.
    const after = client.toObject();
    if (after.webhook) delete after.webhook.key;
    await audit(client, "UPDATE", actor, { before, after });
    return after;
  }

  /*
    Webhook settings. The key is optional on save: left empty, the saved one
    is kept, so the screen never has to show it. Switching on needs a URL and
    a key.
  */
  static async _cleanWebhook(clientId, raw) {
    const current = (await StockApiClientModel.findById(clientId).select("+webhook.key").lean())?.webhook || {};
    const url = String(raw?.url ?? current.url ?? "").trim();
    const newKey = String(raw?.key ?? "").trim();
    const enabled = raw?.enabled === undefined ? !!current.enabled : !!raw.enabled;
    if (url && !isValidWebhookUrl(url)) throw new AppError("Webhook URL must start with https:// or http://", 400);
    if (url.length > 500) throw new AppError("Webhook URL is too long", 400);
    if (newKey && newKey.length > 500) throw new AppError("Webhook key is too long", 400);
    const key = newKey || current.key || "";
    if (enabled && (!url || !key)) throw new AppError("To switch the webhook on, give both the URL and the client's key", 400);
    return { url, key, keyLast4: key ? key.slice(-4) : "", enabled };
  }

  static async sendWebhookTest(id, actor) {
    const client = await loadClient(id);
    const result = await StockApiWebhookService.sendTest(client._id);
    await audit(client, "WEBHOOK_TEST", actor, { reason: result.ok ? `Test delivered (HTTP ${result.statusCode})` : `Test failed: ${result.error}` });
    return result;
  }

  static async webhookDeliveries(id, { skip, limit }) {
    const client = await loadClient(id);
    return StockApiWebhookService.listForClient(client._id, { skip, limit });
  }

  static async retryWebhookDelivery(id, deliveryId) {
    await loadClient(id);
    return StockApiWebhookService.retry({ deliveryId });
  }

  static async setStatus(id, status, reason, actor) {
    if (!API_CLIENT_STATUS_ARRAY.includes(status)) throw new AppError("Invalid status", 400);
    const client = await loadClient(id);
    if (client.status === status) return client;
    const before = client.toObject();
    client.status = status;
    await client.save();
    invalidateApiKeyCache();
    await audit(client, status === API_CLIENT_STATUS.SUSPENDED ? "SUSPEND" : "ACTIVATE", actor, {
      before,
      after: client.toObject(),
      reason: String(reason || "").trim(),
    });
    return client;
  }

  /* The ONLY moment the key exists in readable form. The answer carries it
     once; the database keeps just the hash. */
  static async createKey(id, { name, env, expiresInDays }, actor) {
    const client = await loadClient(id);
    const keyName = String(name || "").trim();
    if (!keyName) throw new AppError("Key name is required", 400);
    if (keyName.length > 60) throw new AppError("Key name must be at most 60 characters", 400);
    const keyEnv = env || API_KEY_ENV.LIVE;
    if (!API_KEY_ENV_ARRAY.includes(keyEnv)) throw new AppError("Invalid environment", 400);

    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== "") {
      const days = Number(expiresInDays);
      if (!EXPIRY_CHOICES.includes(days)) throw new AppError(`Expiry must be one of ${EXPIRY_CHOICES.join(", ")} days, or never`, 400);
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }

    const existing = await StockApiKeyModel.find({ clientId: client._id }).lean();
    if (existing.filter((k) => isActiveKey(k)).length >= MAX_ACTIVE_KEYS) {
      throw new AppError(`A client can hold at most ${MAX_ACTIVE_KEYS} active keys. Revoke an old one first.`, 400);
    }

    const generated = generateApiKey(keyEnv);
    const key = await StockApiKeyModel.create({
      clientId: client._id,
      name: keyName,
      env: keyEnv,
      keyHash: generated.hash,
      prefix: generated.prefix,
      last4: generated.last4,
      expiresAt,
    });

    await audit(client, "GENERATE_KEY", actor, {
      reason: `Key generated: ${keyLabel(key)} (${keyEnv}${expiresAt ? `, expires ${expiresAt.toISOString().slice(0, 10)}` : ", never expires"})`,
    });

    return { key: generated.plain, record: keyOut(key.toObject()) };
  }

  // Only the label changes; the key itself (and so the client's server) is
  // untouched. Old log rows keep the name the key had when they were written.
  static async renameKey(id, keyId, name, actor) {
    const client = await loadClient(id);
    if (!mongoose.isValidObjectId(keyId)) throw new AppError("API key not found", 404);
    const key = await StockApiKeyModel.findOne({ _id: keyId, clientId: client._id });
    if (!key) throw new AppError("API key not found", 404);
    if (key.revokedAt) throw new AppError("A revoked key cannot be renamed", 400);

    const next = String(name || "").trim();
    if (!next) throw new AppError("Key name is required", 400);
    if (next.length > 60) throw new AppError("Key name must be at most 60 characters", 400);
    if (next === key.name) return keyOut(key.toObject());

    const previous = key.name;
    key.name = next;
    await key.save();
    // The actor name on API writes includes the key name, so drop the cache.
    invalidateApiKeyCache();

    await audit(client, "RENAME_KEY", actor, { reason: `Key renamed: ${previous} → ${next} (••••${key.last4})` });
    return keyOut(key.toObject());
  }

  static async revokeKey(id, keyId, reason, actor) {
    const client = await loadClient(id);
    if (!mongoose.isValidObjectId(keyId)) throw new AppError("API key not found", 404);
    const key = await StockApiKeyModel.findOne({ _id: keyId, clientId: client._id });
    if (!key) throw new AppError("API key not found", 404);
    if (key.revokedAt) throw new AppError("This key is already revoked", 400);

    key.revokedAt = new Date();
    key.revokedBy = actorSnapshot(actor);
    key.revokeReason = String(reason || "").trim().slice(0, 500);
    await key.save();
    invalidateApiKeyCache();

    await audit(client, "REVOKE_KEY", actor, { reason: `Key revoked: ${keyLabel(key)}${key.revokeReason ? `: ${key.revokeReason}` : ""}` });
    return keyOut(key.toObject());
  }

  /* ── Request log ───────────────────────────────────────────────────────── */

  static async logs({ clientId, statusClass, method, search, from, to, skip, limit }) {
    const filter = {};
    if (clientId === "unknown") filter.clientId = null;
    else if (clientId) {
      if (!mongoose.isValidObjectId(clientId)) throw new AppError("API client not found", 404);
      filter.clientId = new mongoose.Types.ObjectId(clientId);
    }
    if (statusClass) {
      const base = { "2xx": 200, "4xx": 400, "5xx": 500 }[statusClass];
      if (!base) throw new AppError("status must be 2xx, 4xx or 5xx", 400);
      filter.statusCode = { $gte: base, $lt: base + 100 };
    }
    if (method) filter.method = String(method).toUpperCase();
    if (search) filter.path = { $regex: escapeRegex(search), $options: "i" };
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(`${from}T00:00:00+05:30`);
      if (to) filter.createdAt.$lte = new Date(`${to}T23:59:59.999+05:30`);
    }

    const [rows, total] = await Promise.all([
      StockApiRequestLogModel.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("clientId", "name type")
        .lean(),
      StockApiRequestLogModel.countDocuments(filter),
    ]);
    return { data: rows, total };
  }

  // Today and the last 7 days, for the Usage tab's header.
  static async usage(id) {
    const client = await loadClient(id);
    const since = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    since.setHours(0, 0, 0, 0);

    const perDay = await StockApiRequestLogModel.aggregate([
      { $match: { clientId: client._id, createdAt: { $gte: since } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TZ } },
          total: { $sum: 1 },
          errors: { $sum: { $cond: [{ $gte: ["$statusCode", 400] }, 1, 0] } },
          avgMs: { $avg: "$durationMs" },
        },
      },
    ]);
    const byDay = new Map(perDay.map((d) => [d._id, d]));

    const days = [];
    for (let i = 6; i >= 0; i--) {
      const date = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toLocaleDateString("en-CA", { timeZone: TZ });
      const d = byDay.get(date);
      days.push({ date, total: d?.total || 0, errors: d?.errors || 0, avgMs: d ? Math.round(d.avgMs) : 0 });
    }
    const today = days[days.length - 1];
    return {
      today: { total: today.total, errors: today.errors },
      week: { total: days.reduce((s, d) => s + d.total, 0), errors: days.reduce((s, d) => s + d.errors, 0) },
      days,
    };
  }
}
