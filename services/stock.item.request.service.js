import mongoose from "mongoose";
import StockItemRequestModel, { OPEN_REQUEST_STATUSES } from "../models/stock.item.request.model.js";
import StockSubscriberModel from "../models/stock.subscriber.model.js";
import StockCategoryModel from "../models/stock.category.model.js";
import StockProductDefinitionModel from "../models/stock.product.definition.model.js";
import StockBranchModel from "../models/stock.branch.model.js";
import StockInventoryItemModel from "../models/stock.inventory.item.model.js";
import StockCategoryService from "./stock.category.service.js";
import StockItemMovementService from "./stock.item.movement.service.js";
import StockAuditLogService from "./stock.audit.log.service.js";
import StockApiWebhookService from "./stock.api.webhook.service.js";
import { nextDocumentNumber } from "../helpers/document.number.helper.js";
import { applyDataScope, isWithinDataScope } from "../helpers/data.scope.helper.js";
import { paginate } from "../helpers/pagination.helper.js";
import { AppError } from "../helpers/response.helper.js";
import {
  TRACKING_METHODS,
  CATEGORY_TYPES,
  ITEM_STATUS,
  ITEM_APPROVAL_STATUS,
  ITEM_MOVEMENT_TYPE,
  ITEM_MOVEMENT_REF,
  ITEM_REQUEST_STATUS,
  ITEM_REQUEST_CURRENT_STATUSES,
  ITEM_REQUEST_LINE_STATUS,
  ITEM_REQUEST_CHANNEL_ARRAY,
  ITEM_REQUEST_TYPE,
  UNIT_TYPES,
} from "../constants/stock.enums.js";

/*
  Item Requests: stock issued to subscribers.

  A request asks for one or more CATEGORIES, each with a quantity: its lines
  ("2 × ONT / Single Band", "100 m × Drop Cable"). Which product goes out is
  the store's call, and a line may be filled from several products of its
  category.

  Process since 2026-12 (see ITEM_REQUEST_STATUS):
    - only ISSUE (Return / Replace were removed, to be rebuilt later);
    - the requester (the NOC website over the public API) only SENDS. It
      cannot withdraw, cancel or resend; needing more is a new request;
    - the store issues (partly given is still PENDING), closes a line it
      cannot fill, Short Closes once something was given, or Declines
      before anything was;
    - every store change is reported back to the sending API client by
      webhook, queued in the same transaction (StockApiWebhookService).

  Issuing is the step that moves stock: chosen units (or metres off batches)
  leave AVAILABLE for ASSIGNED, carry the subscriber on `assignedTo`, and get an
  ISSUED row on their timeline, all in the caller's transaction.
*/

const MODULE_KEY = "item-requests";
const ENTITY_TYPE = "item-requests";
const TEXT_MAX = 300;
const round3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const text = (v, max = TEXT_MAX) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
const oid = (v) => new mongoose.Types.ObjectId(String(v));

const personOf = (user) => ({
  userId: user?._id || user?.id || null,
  employeeCode: user?.employeeCode || "",
  name: user?.name || "",
});

const assertDataScope = (request, dataAccess) => {
  if (!isWithinDataScope(request, dataAccess, MODULE_KEY)) throw new Error("Item request not found");
};

const assertChannel = (channel) => {
  if (!ITEM_REQUEST_CHANNEL_ARRAY.includes(channel)) throw new Error(`Unknown request channel: ${channel}`);
};

// The website's extra subscriber columns, kept as plain text values. Anything
// nested is dropped rather than stored as an opaque blob nobody can show.
const cleanExtraFields = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 50)) {
    const key = text(k, 60);
    if (!key || v === null || v === undefined || typeof v === "object") continue;
    out[key] = text(v, 500);
  }
  return out;
};

// How a unit is named on the request: its serial / MAC values, else whatever
// fields it has.
const unitLabel = (item) => {
  const ids = (item.identifiers || []).map((k) => k.slice(k.indexOf(":") + 1));
  if (ids.length) return ids.join(" / ");
  const vals = Object.values(item.fieldValues || {}).filter((v) => v !== null && v !== undefined && v !== "");
  return vals.length ? vals.join(" / ") : String(item._id).slice(-6).toUpperCase();
};

// Free stock at a branch: individual units counted, batches summed. A unit on
// a pending Lost Items entry is held (lock) and is not free.
const FREE = { isActive: true, status: ITEM_STATUS.AVAILABLE, approvalStatus: ITEM_APPROVAL_STATUS.APPROVED, lock: null };

const MAX_REQUEST_LINES = 20;
// Rows from before request types existed have no type: they are issues.
const ISSUE_TYPE_FILTER = { $in: [ITEM_REQUEST_TYPE.ISSUE, null] };

// What a line still owes: nothing once it is closed.
const lineRemaining = (l) => (l.closure ? 0 : round3(Math.max(0, (l.requestedQty || 0) - (l.issuedQty || 0))));
const lineClosedShort = (l) => !!l.closure && (l.issuedQty || 0) < (l.requestedQty || 0);
const lineStatusOf = (l) =>
  lineClosedShort(l)
    ? ITEM_REQUEST_LINE_STATUS.CLOSED
    : (l.issuedQty || 0) >= (l.requestedQty || 0)
      ? ITEM_REQUEST_LINE_STATUS.DONE
      : (l.issuedQty || 0) > 0
        ? ITEM_REQUEST_LINE_STATUS.PARTIAL
        : ITEM_REQUEST_LINE_STATUS.PENDING;
// "3" / "50 meter": for history notes.
const qtyLabel = (l, n) => `${round3(n)}${l.trackingMethod === TRACKING_METHODS.QUANTITY && l.unit ? ` ${l.unit}` : ""}`;

/*
  Where a request stands, from its lines. Not settled → PENDING (however much
  was given). Settled with nothing given → DECLINED (every line closed with
  nothing out). Otherwise CLOSED, or SHORT_CLOSED if a line was closed short.
*/
const progressStatus = (r) => {
  const lines = r.lines || [];
  if (!lines.every((l) => lineRemaining(l) <= 0)) return ITEM_REQUEST_STATUS.PENDING;
  if (!((r.issuedQty || 0) > 0)) return ITEM_REQUEST_STATUS.DECLINED;
  return lines.some(lineClosedShort) ? ITEM_REQUEST_STATUS.SHORT_CLOSED : ITEM_REQUEST_STATUS.CLOSED;
};

const anythingIssued = (r) => (r.issuedQty || 0) > 0;
const isOpen = (r) => OPEN_REQUEST_STATUSES.includes(r.status);

// What a quantity of a line counts: pieces for individual units, else the batch unit.
const unitOf = (l) => (l.trackingMethod === TRACKING_METHODS.INDIVIDUAL ? UNIT_TYPES.PIECES : l.unit || UNIT_TYPES.PIECES);

// What was handed over, per product, across every visit; for one request
// line when `lineId` is given.
const issuedByProduct = (issues = [], lineId = null) => {
  const map = new Map();
  for (const iss of issues)
    for (const l of iss.lines || []) {
      if (lineId && String(l.requestLineId) !== String(lineId)) continue;
      const key = String(l.productDefinitionId);
      const row = map.get(key) || { productDefinitionId: l.productDefinitionId, productName: l.productName, quantity: 0 };
      row.quantity = round3(row.quantity + l.quantity);
      map.set(key, row);
    }
  return [...map.values()];
};

export default class StockItemRequestService {
  /* ====================================================================== */
  /* Category kind: what "5" means for a category                           */
  /* ====================================================================== */

  /*
    A category-wide quantity only means something when every active product
    in the category is counted the same way: all individual units, or all
    batches in the same unit. A category mixing pieces and metres cannot be
    requested ("5" would be 5 of what?) until the category is sorted out.
  */
  static async _categoryKind(categoryId, session = null) {
    const products = await StockProductDefinitionModel.find({ categoryId, isActive: true })
      .select("_id name trackingMethod unit")
      .sort({ name: 1 })
      .session(session)
      .lean();
    if (!products.length) throw new AppError("Invalid category: it has no active products", 400);
    const kinds = new Set(products.map((p) => `${p.trackingMethod}|${p.unit || ""}`));
    if (kinds.size > 1)
      throw new AppError(
        "This category mixes products counted differently (units and metres), so it can't be requested by quantity until its products match",
        400
      );
    return { products, trackingMethod: products[0].trackingMethod, unit: products[0].unit || null };
  }

  /* ====================================================================== */
  /* Catalog: what a requester can pick from                                */
  /* ====================================================================== */

  /*
    Leaf categories with active products, by full path, each with what its
    quantity counts (units or metres). Leaves mixing the two are left out:
    they cannot be requested by quantity.
  */
  static async catalogCategories() {
    const rows = await StockProductDefinitionModel.aggregate([
      { $match: { isActive: true } },
      { $group: { _id: "$categoryId", kinds: { $addToSet: { t: "$trackingMethod", u: "$unit" } } } },
    ]);
    const kindByCategory = new Map(rows.map((r) => [String(r._id), r.kinds]));
    const leaves = await StockCategoryModel.find({
      _id: { $in: rows.map((r) => r._id) },
      isActive: true,
      type: CATEGORY_TYPES.LEAF,
    })
      .select("name path")
      .lean();

    const categories = [];
    for (const c of leaves) {
      const kinds = kindByCategory.get(String(c._id)) || [];
      if (kinds.length !== 1) continue;
      const trackingMethod = kinds[0].t;
      categories.push({
        _id: c._id,
        name: c.name,
        path: await StockCategoryService.buildDisplayPath(c.path),
        trackingMethod,
        unit: unitOf({ trackingMethod, unit: kinds[0].u }),
      });
    }
    return categories.sort((a, b) => a.path.localeCompare(b.path));
  }

  /* ====================================================================== */
  /* Requester side                                                         */
  /* ====================================================================== */

  // The branch stock goes out from.
  static async _resolveBranch(body, session) {
    if (!mongoose.isValidObjectId(body?.branchId)) throw new AppError("Branch is required", 400);
    const branch = await StockBranchModel.findOne({ _id: body.branchId, isActive: true }).session(session).lean();
    if (!branch) throw new AppError("Invalid branch selected", 400);
    return branch;
  }

  // A leaf category whose products are all counted the same way.
  static async _resolveLeaf(categoryId, session) {
    if (!mongoose.isValidObjectId(categoryId)) throw new AppError("Category is required", 400);
    const category = await StockCategoryModel.findOne({ _id: categoryId, isActive: true }).session(session).lean();
    if (!category) throw new AppError("Invalid category selected", 400);
    if (category.type !== CATEGORY_TYPES.LEAF) throw new AppError("Invalid category: pick the last level (a leaf category)", 400);
    const { trackingMethod, unit } = await StockItemRequestService._categoryKind(category._id, session);
    return { category, categoryPath: await StockCategoryService.buildDisplayPath(category.path, session), trackingMethod, unit };
  }

  // An outgoing line for `qty` of a leaf category.
  static async _line(categoryId, qty, session) {
    const leaf = await StockItemRequestService._resolveLeaf(categoryId, session);
    if (leaf.trackingMethod === TRACKING_METHODS.INDIVIDUAL && !Number.isInteger(qty))
      throw new AppError(`${leaf.categoryPath}: quantity must be a whole number`, 400);
    return {
      categoryId: leaf.category._id,
      categoryPath: leaf.categoryPath,
      trackingMethod: leaf.trackingMethod,
      unit: leaf.unit,
      requestedQty: round3(qty),
      issuedQty: 0,
      closure: null,
    };
  }

  /*
    body.items: [{ categoryId, quantity }], up to 20 categories. The same
    category twice is one line, its quantities added.
  */
  static async _resolveIssueLines(body, session) {
    const inputs = Array.isArray(body?.items) ? body.items : [];
    if (!inputs.length) throw new AppError("Add at least one item: a category and a quantity", 400);
    const byCategory = new Map();
    inputs.forEach((it, i) => {
      if (!mongoose.isValidObjectId(it?.categoryId)) throw new AppError(`Item ${i + 1}: choose a category`, 400);
      const qty = Number(it.quantity);
      if (!Number.isFinite(qty) || qty <= 0) throw new AppError(`Item ${i + 1}: quantity must be more than 0`, 400);
      const key = String(it.categoryId);
      byCategory.set(key, round3((byCategory.get(key) || 0) + qty));
    });
    if (byCategory.size > MAX_REQUEST_LINES) throw new AppError(`Invalid: at most ${MAX_REQUEST_LINES} items per request`, 400);
    const lines = [];
    for (const [categoryId, qty] of byCategory) lines.push(await StockItemRequestService._line(categoryId, qty, session));
    return lines;
  }

  /*
    The same categories still owed to this subscriber on OTHER open requests,
    at any branch. Allowed (a new request is never blocked for it), but worth a
    warning on both sides: the requester when sending, the store when issuing,
    so the subscriber is not given the same thing twice by mistake.
  */
  static async _openOnOtherRequests(subscriberId, categoryIds, excludeRequestId = null) {
    if (!categoryIds.length) return [];
    const filter = {
      isActive: true,
      type: ISSUE_TYPE_FILTER,
      status: { $in: OPEN_REQUEST_STATUSES },
      subscriberId,
      "lines.categoryId": { $in: categoryIds },
    };
    if (excludeRequestId) filter._id = { $ne: excludeRequestId };
    const rows = await StockItemRequestModel.find(filter).select("requestNumber branchId lines").populate({ path: "branchId", select: "name" }).lean();
    const wanted = new Set(categoryIds.map(String));
    const out = [];
    for (const r of rows)
      for (const l of r.lines || [])
        if (wanted.has(String(l.categoryId)) && lineRemaining(l) > 0)
          out.push({
            categoryId: l.categoryId,
            categoryPath: l.categoryPath,
            requestId: r._id,
            requestNumber: r.requestNumber,
            branchName: r.branchId?.name || "",
            remainingQty: lineRemaining(l),
            issuedQty: l.issuedQty || 0,
            requestedQty: l.requestedQty || 0,
          });
    return out;
  }

  static _warnings(list) {
    return list.map(
      (o) => `${o.categoryPath} is already pending for this subscriber on ${o.requestNumber} (${o.issuedQty}/${o.requestedQty} given, ${o.branchName})`
    );
  }

  static _summary(r) {
    return r.lines.map((l) => `${l.categoryPath} × ${qtyLabel(l, l.requestedQty)}`).join("; ");
  }

  // The website owns its subscribers; this keeps the latest copy of the ones
  // that asked for stock.
  static async _upsertSubscriber(channel, input, session) {
    const orderId = text(input?.orderId, 100);
    if (!orderId) throw new AppError("Subscriber order ID is required", 400);
    const extraFields = cleanExtraFields(input.extraFields);
    if (input.name !== undefined && !extraFields.name) extraFields.name = text(input.name, 150);
    const snapshot = {
      orderId,
      username: text(input.username, 150),
      serviceType: text(input.serviceType, 60),
      extraFields,
    };
    const subscriber = await StockSubscriberModel.findOneAndUpdate(
      { channel, orderIdKey: orderId.toUpperCase() },
      { $set: { ...snapshot, lastRequestAt: new Date() }, $setOnInsert: { channel, orderIdKey: orderId.toUpperCase() } },
      { new: true, upsert: true, session }
    );
    return { subscriber, snapshot };
  }

  /*
    A new ISSUE request. body:
      { subscriber: { orderId, username, name?, serviceType, extraFields? },
        branchId, items: [{ categoryId, quantity }], requestedBy: { id, name }, remarks }
    Returns the request (public shape) plus `warnings`.
  */
  static async createRequest(body, channel, session, { apiClientId = null } = {}) {
    assertChannel(channel);
    if (body?.type && body.type !== ITEM_REQUEST_TYPE.ISSUE)
      throw new AppError("Only ISSUE requests are accepted. Return and Replace are not available yet.", 400);

    const { subscriber, snapshot } = await StockItemRequestService._upsertSubscriber(channel, body?.subscriber || {}, session);
    const branch = await StockItemRequestService._resolveBranch(body, session);
    const lines = await StockItemRequestService._resolveIssueLines(body, session);
    const requestedBy = { externalUserId: text(body.requestedBy?.id, 100), name: text(body.requestedBy?.name, 150) };

    const requestNumber = await nextDocumentNumber({ model: StockItemRequestModel, field: "requestNumber", prefix: "REQ", session });
    const [request] = await StockItemRequestModel.create(
      [
        {
          requestNumber,
          type: ITEM_REQUEST_TYPE.ISSUE,
          channel,
          apiClientId,
          branchId: branch._id,
          lines,
          requestedQty: round3(lines.reduce((s, l) => s + l.requestedQty, 0)),
          issuedQty: 0,
          subscriberId: subscriber._id,
          subscriber: snapshot,
          requestedBy,
          remarks: text(body.remarks, 1000),
          history: [{ action: "CREATED", byName: requestedBy.name, note: StockItemRequestService._summary({ lines }) }],
        },
      ],
      { session }
    );
    await StockAuditLogService.recordAudit({
      entityType: ENTITY_TYPE, entityId: request._id, action: "CREATE", actor: { name: requestedBy.name }, before: null, after: request.toObject(),
    });

    const others = await StockItemRequestService._openOnOtherRequests(subscriber._id, lines.map((l) => l.categoryId), request._id);
    return {
      ...StockItemRequestService.publicView(request.toObject(), { branchName: branch.name }),
      warnings: StockItemRequestService._warnings(others),
    };
  }

  /*
    What a requester sees of a request, over the public API and in every
    webhook. Fields here are a contract: adding is fine, renaming or removing
    is a breaking change. `sequence` only grows (one per history entry), so a
    receiver can ignore an older copy that arrives late.
  */
  static publicView(r, { branchName } = {}) {
    const lineById = new Map((r.lines || []).map((l) => [String(l._id), l]));
    return {
      id: String(r._id),
      requestNumber: r.requestNumber,
      type: r.type || ITEM_REQUEST_TYPE.ISSUE,
      status: r.status,
      sequence: (r.history || []).length,
      branch: { id: String(r.branchId?._id || r.branchId), name: branchName ?? r.branchId?.name ?? "" },
      subscriber: {
        orderId: r.subscriber?.orderId || "",
        username: r.subscriber?.username || "",
        serviceType: r.subscriber?.serviceType || "",
        extraFields: r.subscriber?.extraFields || {},
      },
      requestedBy: { id: r.requestedBy?.externalUserId || "", name: r.requestedBy?.name || "" },
      remarks: r.remarks || "",
      lines: (r.lines || []).map((l) => ({
        id: String(l._id),
        categoryId: String(l.categoryId),
        category: l.categoryPath,
        unit: unitOf(l),
        requestedQty: l.requestedQty,
        issuedQty: l.issuedQty || 0,
        remainingQty: lineRemaining(l),
        status: lineStatusOf(l),
        closedReason: l.closure?.reason || null,
        issued: issuedByProduct(r.issues, l._id).map(({ productName, quantity }) => ({ productName, quantity })),
      })),
      requestedQty: r.requestedQty || 0,
      issuedQty: r.issuedQty || 0,
      issues: (r.issues || []).map((i) => ({
        at: i.at,
        byName: i.by?.name || "",
        items: (i.lines || []).map((l) => ({
          lineId: String(l.requestLineId),
          category: lineById.get(String(l.requestLineId))?.categoryPath || "",
          productName: l.productName,
          quantity: l.quantity,
          units: (l.units || []).map((u) => u.label),
        })),
      })),
      // Why it ended: the Short Close / Decline reason.
      closure: r.closure ? { reason: r.closure.reason, at: r.closure.at, byName: r.closure.by?.name || "" } : null,
      history: (r.history || []).map((h) => ({ action: h.action, at: h.at, byName: h.byName || "", note: h.note || "" })),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  // Only the client that sent a request may read it back.
  static _requesterFilter(channel, apiClientId) {
    assertChannel(channel);
    const filter = { channel, isActive: true, type: ISSUE_TYPE_FILTER };
    if (apiClientId) filter.apiClientId = apiClientId;
    return filter;
  }

  // By id or by request number (REQ-2026-0042).
  static async getForRequester(idOrNumber, channel, { apiClientId = null } = {}) {
    const filter = StockItemRequestService._requesterFilter(channel, apiClientId);
    const key = String(idOrNumber || "").trim();
    if (mongoose.isValidObjectId(key)) filter._id = key;
    else if (key) filter.requestNumber = key.toUpperCase();
    else throw new Error("Item request not found");
    const r = await StockItemRequestModel.findOne(filter).populate({ path: "branchId", select: "name" }).lean();
    if (!r) throw new Error("Item request not found");
    return StockItemRequestService.publicView(r);
  }

  static async listForRequester({ channel, apiClientId = null, orderId, status, skip = 0, limit = 50 } = {}) {
    const filter = StockItemRequestService._requesterFilter(channel, apiClientId);
    if (orderId) {
      const sub = await StockSubscriberModel.findOne({ channel, orderIdKey: String(orderId).trim().toUpperCase() }).select("_id").lean();
      if (!sub) return { data: [], total: 0 };
      filter.subscriberId = sub._id;
    }
    if (status) {
      const s = String(status).toUpperCase();
      if (!ITEM_REQUEST_CURRENT_STATUSES.includes(s)) throw new AppError(`status must be one of: ${ITEM_REQUEST_CURRENT_STATUSES.join(", ")}`, 400);
      filter.status = s === ITEM_REQUEST_STATUS.PENDING ? { $in: OPEN_REQUEST_STATUSES } : s;
    }
    const [rows, total] = await Promise.all([
      StockItemRequestModel.find(filter).populate({ path: "branchId", select: "name" }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      StockItemRequestModel.countDocuments(filter),
    ]);
    return { data: rows.map((r) => StockItemRequestService.publicView(r)), total };
  }

  /*
    Tell the sending API client what just happened (webhook), inside the
    caller's transaction. A request with no client (older rows) or a client
    without a webhook queues nothing.
  */
  static async _notify(request, event, session) {
    if (!request.apiClientId) return;
    const branch = await StockBranchModel.findById(request.branchId).select("name").session(session).lean();
    await StockApiWebhookService.enqueue(
      {
        clientId: request.apiClientId,
        event,
        refId: request._id,
        refNumber: request.requestNumber,
        payload: StockItemRequestService.publicView(request.toObject(), { branchName: branch?.name || "" }),
      },
      session
    );
  }

  /* ====================================================================== */
  /* Store side                                                             */
  /* ====================================================================== */

  // The store-side filter WITHOUT the branch scope; callers apply it.
  // Return / Replace rows from before 2026-12 are not listed any more.
  static _storeFilter({ status, branchId, search }) {
    const filter = { isActive: true, type: ISSUE_TYPE_FILTER };
    if (status === ITEM_REQUEST_STATUS.PENDING) filter.status = { $in: OPEN_REQUEST_STATUSES };
    else if (status && ITEM_REQUEST_CURRENT_STATUSES.includes(status)) filter.status = status;
    if (branchId && mongoose.isValidObjectId(branchId)) filter.branchId = oid(branchId);
    if (search) {
      const rx = { $regex: escapeRegex(String(search).trim()), $options: "i" };
      filter.$or = [{ requestNumber: rx }, { "subscriber.orderId": rx }, { "subscriber.username": rx }, { "lines.categoryPath": rx }];
    }
    return filter;
  }

  static async list(query, dataAccess) {
    const { skip, limit } = paginate(query);
    const filter = applyDataScope(StockItemRequestService._storeFilter(query), dataAccess, MODULE_KEY);
    const [data, total] = await Promise.all([
      StockItemRequestModel.find(filter)
        .select("requestNumber type status channel apiClientId branchId subscriber lines requestedQty issuedQty requestedBy closure createdAt updatedAt")
        .populate({ path: "branchId", select: "name code" })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      StockItemRequestModel.countDocuments(filter),
    ]);
    const sync = await StockApiWebhookService.latestByRef(data.filter((r) => r.apiClientId).map((r) => r._id));
    data.forEach((r) => {
      (r.lines || []).forEach((l) => (l.status = lineStatusOf(l)));
      r.webhook = sync.get(String(r._id)) || null;
    });
    return { data, total };
  }

  // Tab counts over the same branch / search filter. Pending includes legacy PARTIAL.
  static async statusCounts(query, dataAccess) {
    const filter = applyDataScope(StockItemRequestService._storeFilter({ ...query, status: undefined }), dataAccess, MODULE_KEY);
    const rows = await StockItemRequestModel.aggregate([{ $match: filter }, { $group: { _id: "$status", n: { $sum: 1 } } }]);
    const counts = Object.fromEntries(ITEM_REQUEST_CURRENT_STATUSES.map((s) => [s, 0]));
    counts.ALL = 0;
    for (const r of rows) {
      const key = r._id === ITEM_REQUEST_STATUS.PARTIAL ? ITEM_REQUEST_STATUS.PENDING : r._id;
      if (key in counts) counts[key] += r.n;
      counts.ALL += r.n;
    }
    return counts;
  }

  static async _load(id, session, dataAccess) {
    if (!mongoose.isValidObjectId(id)) throw new Error("Item request not found");
    const request = await StockItemRequestModel.findOne({ _id: id, isActive: true }).session(session);
    if (!request) throw new Error("Item request not found");
    assertDataScope(request, dataAccess);
    return request;
  }

  // Free quantity of each given product at a branch.
  static async _freeByProduct(productIds, branchId, session = null) {
    if (!productIds.length) return new Map();
    const rows = await StockInventoryItemModel.aggregate([
      {
        $match: {
          ...FREE,
          productDefinitionId: { $in: productIds.map(oid) },
          branchId: oid(branchId),
          $or: [{ quantity: null }, { quantity: { $gt: 0 } }],
        },
      },
      { $group: { _id: "$productDefinitionId", qty: { $sum: { $ifNull: ["$quantity", 1] } } } },
    ]).session(session);
    return new Map(rows.map((r) => [String(r._id), round3(r.qty)]));
  }

  /*
    The request, with each line's progress and, while the line is still open,
    every active product of its category with how much is free at the
    request's branch, and what has gone out on it so far per product.
  */
  static async getById(id, dataAccess) {
    const request = await StockItemRequestService._load(id, null, dataAccess);
    const r = await StockItemRequestModel.findById(request._id).populate({ path: "branchId", select: "name code" }).lean();
    assertDataScope({ ...r, branchId: r.branchId?._id }, dataAccess);

    r.type = r.type || ITEM_REQUEST_TYPE.ISSUE;
    r.lines = r.lines || [];
    r.issuedByProduct = issuedByProduct(r.issues);

    const open = isOpen(r);
    const openCategories = open ? r.lines.filter((l) => lineRemaining(l) > 0).map((l) => l.categoryId) : [];
    const products = openCategories.length
      ? await StockProductDefinitionModel.find({ categoryId: { $in: openCategories }, isActive: true })
          .select("_id name categoryId trackingMethod unit")
          .sort({ name: 1 })
          .lean()
      : [];
    const free = await StockItemRequestService._freeByProduct(products.map((p) => p._id), r.branchId._id);

    r.lines = r.lines.map((l) => {
      const remainingQty = lineRemaining(l);
      const mine = remainingQty > 0 ? products.filter((p) => String(p.categoryId) === String(l.categoryId)) : [];
      const withFree = mine.map((p) => ({ _id: p._id, name: p.name, availableQty: free.get(String(p._id)) || 0 }));
      return {
        ...l,
        status: lineStatusOf(l),
        remainingQty,
        issuedByProduct: issuedByProduct(r.issues, l._id),
        products: withFree,
        availableQty: remainingQty > 0 ? round3(withFree.reduce((s, p) => s + p.availableQty, 0)) : null,
      };
    });
    r.remainingQty = round3(r.lines.reduce((s, l) => s + l.remainingQty, 0));
    // The same category also owed to this subscriber on another open request:
    // a warning, so the subscriber is not given it twice.
    r.openElsewhere = open ? await StockItemRequestService._openOnOtherRequests(r.subscriberId, openCategories, r._id) : [];
    r.webhook = r.apiClientId ? (await StockApiWebhookService.latestByRef([r._id])).get(String(r._id)) || null : null;
    return r;
  }

  // One of the request's lines, by id, or the only one still open when none is named.
  static _pickLine(request, lineId) {
    if (lineId) {
      const line = mongoose.isValidObjectId(lineId) ? request.lines.id(lineId) : null;
      if (!line) throw new AppError("Invalid: that item is not on this request", 400);
      return line;
    }
    const open = request.lines.filter((l) => lineRemaining(l) > 0);
    if (open.length !== 1) throw new AppError("Choose which item of the request", 400);
    return open[0];
  }

  /*
    What the store may pick from for one line: every active product of its
    category, at the request's branch, free. Individual: the units
    (optionally one product's, or a serial search). Batch: free quantity per
    product.
  */
  static async availableUnits(id, { lineId, search, productId } = {}, dataAccess) {
    const request = await StockItemRequestService._load(id, null, dataAccess);
    const line = StockItemRequestService._pickLine(request, lineId);
    const products = await StockProductDefinitionModel.find({ categoryId: line.categoryId, isActive: true })
      .select("_id name trackingMethod unit")
      .sort({ name: 1 })
      .lean();
    const nameById = new Map(products.map((p) => [String(p._id), p.name]));
    const ids = productId && nameById.has(String(productId)) ? [oid(productId)] : products.map((p) => p._id);

    if (line.trackingMethod === TRACKING_METHODS.INDIVIDUAL) {
      const filter = { ...FREE, productDefinitionId: { $in: ids }, branchId: request.branchId, quantity: null };
      if (search) filter.identifiers = { $regex: escapeRegex(String(search).trim().toUpperCase()) };
      const units = await StockInventoryItemModel.find(filter)
        .select("productDefinitionId fieldValues identifiers condition source warranty receivedAt")
        .sort({ receivedAt: 1 })
        .limit(500)
        .lean();
      return {
        lineId: line._id,
        trackingMethod: line.trackingMethod,
        products: products.map((p) => ({ _id: p._id, name: p.name })),
        units: units.map((u) => ({ ...u, label: unitLabel(u), productName: nameById.get(String(u.productDefinitionId)) || "" })),
      };
    }
    const free = await StockItemRequestService._freeByProduct(ids, request.branchId);
    return {
      lineId: line._id,
      trackingMethod: line.trackingMethod,
      unit: line.unit,
      products: products
        .filter((p) => ids.some((x) => String(x) === String(p._id)))
        .map((p) => ({ _id: p._id, name: p.name, availableQty: free.get(String(p._id)) || 0 })),
    };
  }

  // Individual: flip the exact units. Returns { quantity, movements, issueLines }.
  static async _issueUnits(request, unitIds, categoryProductIds, ctx, session) {
    const ids = [...new Set(unitIds.map(String))];
    if (ids.some((x) => !mongoose.isValidObjectId(x))) throw new AppError("Invalid unit selected", 400);
    const units = await StockInventoryItemModel.find({
      ...FREE,
      _id: { $in: ids },
      productDefinitionId: { $in: categoryProductIds },
      branchId: request.branchId,
      quantity: null,
    })
      .populate({ path: "productDefinitionId", select: "name" })
      .session(session)
      .lean();
    if (units.length !== ids.length)
      throw new AppError(`${ids.length - units.length} chosen unit(s) are not of this item's category, or no longer available here. Refresh and pick again`, 409);

    // The status in the filter is the guard against the same unit being issued
    // twice at once: the second writer matches nothing.
    const res = await StockInventoryItemModel.updateMany(
      { _id: { $in: ids }, status: ITEM_STATUS.AVAILABLE },
      { $set: { status: ITEM_STATUS.ASSIGNED, assignedTo: ctx.assignedTo } },
      { session }
    );
    if (res.modifiedCount !== ids.length) throw new AppError("A chosen unit was just issued elsewhere. Refresh and pick again", 409);

    const byProduct = new Map();
    for (const u of units) {
      const pid = String(u.productDefinitionId._id);
      if (!byProduct.has(pid)) byProduct.set(pid, { productDefinitionId: u.productDefinitionId._id, productName: u.productDefinitionId.name, units: [] });
      byProduct.get(pid).units.push({ inventoryItemId: u._id, label: unitLabel(u) });
    }
    return {
      quantity: ids.length,
      movements: units.map((u) => ({
        inventoryItemId: u._id,
        productDefinitionId: u.productDefinitionId._id,
        type: ITEM_MOVEMENT_TYPE.ISSUED,
        at: ctx.now,
        fromBranchId: request.branchId,
        status: ITEM_STATUS.ASSIGNED,
        ref: ctx.ref,
        note: ctx.note,
      })),
      issueLines: [...byProduct.values()].map((l) => ({ ...l, quantity: l.units.length })),
    };
  }

  /*
    Batch: take `qty` of one product off its batches, oldest first. Same split
    as a transfer: each source batch gives a part, and that part becomes its
    own ASSIGNED batch carrying the source's origin, cost and warranty, so
    "what did ORD-101 get, from which invoice" stays answerable.
  */
  static async _issueBatch(request, product, qty, ctx, session) {
    const batches = await StockInventoryItemModel.find({
      ...FREE,
      productDefinitionId: product._id,
      branchId: request.branchId,
      quantity: { $gt: 0 },
    })
      .sort({ receivedAt: 1, createdAt: 1 })
      .session(session);
    const free = round3(batches.reduce((s, b) => s + b.quantity, 0));
    if (free < qty) throw new AppError(`${product.name}: only ${free} available at this branch`, 409);

    const movements = [];
    const units = [];
    let left = qty;
    for (const batch of batches) {
      if (left <= 0) break;
      const take = round3(Math.min(left, batch.quantity));
      batch.quantity = round3(batch.quantity - take);
      left = round3(left - take);
      await batch.save({ session });
      const src = batch.toObject();
      const [given] = await StockInventoryItemModel.create(
        [
          {
            productDefinitionId: product._id,
            vendorId: src.vendorId,
            branchId: request.branchId,
            invoiceId: src.invoiceId,
            status: ITEM_STATUS.ASSIGNED,
            approvalStatus: ITEM_APPROVAL_STATUS.APPROVED,
            isFoc: src.isFoc,
            quantity: take,
            fieldValues: src.fieldValues,
            source: src.source,
            condition: src.condition,
            warranty: src.warranty,
            purchaseCost: src.purchaseCost,
            purchaseDate: src.purchaseDate,
            receivedAt: src.receivedAt,
            receivedBy: src.receivedBy,
            assignedTo: ctx.assignedTo,
          },
        ],
        { session }
      );
      const base = {
        productDefinitionId: product._id,
        type: ITEM_MOVEMENT_TYPE.ISSUED,
        at: ctx.now,
        quantity: take,
        fromBranchId: request.branchId,
        ref: ctx.ref,
        note: ctx.note,
      };
      movements.push(
        { ...base, inventoryItemId: batch._id, relatedItemId: given._id, status: batch.status },
        { ...base, inventoryItemId: given._id, relatedItemId: batch._id, status: ITEM_STATUS.ASSIGNED }
      );
      units.push({ inventoryItemId: given._id, label: src.source?.refNumber || unitLabel(src), quantity: take });
    }
    return { movements, issueLine: { productDefinitionId: product._id, productName: product.name, quantity: qty, units } };
  }

  /*
    Issue: one handover, some or all of what is still owed, for any of the
    request's open lines at once, each from any product(s) of its category.
      { lines: [{ requestLineId,
                  inventoryItemIds: [...]                              (individual)
                  quantities: [{ productDefinitionId, quantity }] }] } (batch)
    The older single-line body ({ inventoryItemIds } / { quantities }) is
    taken for the one line still open.
  */
  static async issue(id, body, user, session, dataAccess) {
    const request = await StockItemRequestService._load(id, session, dataAccess);
    if (!isOpen(request)) throw new AppError("This request is no longer open for issuing", 400);
    const before = request.toObject();
    if (!request.lines.some((l) => lineRemaining(l) > 0)) throw new AppError("Everything on this request has already been issued", 400);
    const raw = Array.isArray(body?.lines)
      ? body.lines
      : [{ requestLineId: StockItemRequestService._pickLine(request, null)._id, inventoryItemIds: body?.inventoryItemIds, quantities: body?.quantities }];

    const now = new Date();
    const by = personOf(user);
    const issueLines = await StockItemRequestService._applyIssue(request, raw, by, now, session);
    request.status = progressStatus(request);
    request.history.push({
      action: "ISSUED",
      at: now,
      byName: by.name,
      note: issueLines.map((l) => `${l.productName} ×${l.quantity}`).join(", "),
    });
    StockItemRequestService._noteSettled(request, now, by.name);
    await request.save({ session });

    await StockAuditLogService.recordAudit({
      entityType: ENTITY_TYPE, entityId: request._id, action: "ISSUE", actor: user, before, after: request.toObject(),
    });
    await StockItemRequestService._notify(request, "ISSUED", session);
    // Not getById: that reads outside this transaction and would show the
    // request as it was before the issue. The screen reloads after commit.
    return request.toObject();
  }

  /*
    The stock half of an issue, on a loaded request: moves the units, records
    their timeline and the handover on the request. The caller sets status and
    history and saves.
  */
  static async _applyIssue(request, raw, by, now, session) {
    const given = (x) => (Array.isArray(x?.inventoryItemIds) && x.inventoryItemIds.length) || (Array.isArray(x?.quantities) && x.quantities.some((q) => Number(q?.quantity) > 0));
    const inputs = raw.filter(given);
    if (!inputs.length) throw new AppError("Choose at least one unit or quantity to issue", 400);
    if (new Set(inputs.map((x) => String(x.requestLineId))).size !== inputs.length) throw new AppError("Invalid: an item is listed twice", 400);
    const allUnitIds = inputs.flatMap((x) => (Array.isArray(x.inventoryItemIds) ? x.inventoryItemIds.map(String) : []));
    if (new Set(allUnitIds).size !== allUnitIds.length) throw new AppError("Invalid: a unit is chosen twice", 400);

    const work = inputs.map((x) => {
      const line = StockItemRequestService._pickLine(request, x.requestLineId);
      if (line.closure) throw new AppError(`${line.categoryPath}: this item is closed`, 400);
      if (!(lineRemaining(line) > 0)) throw new AppError(`${line.categoryPath}: everything is already issued`, 400);
      return { line, input: x, cap: lineRemaining(line) };
    });

    const products = await StockProductDefinitionModel.find({ categoryId: { $in: work.map((w) => w.line.categoryId) }, isActive: true })
      .select("_id name categoryId trackingMethod unit")
      .session(session)
      .lean();

    const ctx = {
      now,
      assignedTo: {
        kind: "SUBSCRIBER",
        subscriberId: request.subscriberId,
        orderId: request.subscriber.orderId,
        username: request.subscriber.username,
        serviceType: request.subscriber.serviceType,
        requestId: request._id,
        requestNumber: request.requestNumber,
        assignedAt: now,
      },
      ref: { type: ITEM_MOVEMENT_REF.ITEM_REQUEST, refId: request._id, refNumber: request.requestNumber },
      note: `Issued to ${request.subscriber.orderId}${request.subscriber.username ? ` · ${request.subscriber.username}` : ""}`,
    };

    let movements = [];
    const issueLines = [];
    let total = 0;

    for (const { line, input, cap } of work) {
      const mine = products.filter((p) => String(p.categoryId) === String(line.categoryId));
      const left = (n) => `only ${qtyLabel(line, n)} left to issue`;
      let lineIssued = [];
      let qty = 0;

      if (line.trackingMethod === TRACKING_METHODS.INDIVIDUAL) {
        const unitIds = Array.isArray(input.inventoryItemIds) ? input.inventoryItemIds : [];
        if (!unitIds.length) throw new AppError(`${line.categoryPath}: choose units, not a quantity`, 400);
        if (new Set(unitIds.map(String)).size > cap) throw new AppError(`${line.categoryPath}: ${left(cap)}`, 400);
        const out = await StockItemRequestService._issueUnits(request, unitIds, mine.map((p) => p._id), ctx, session);
        movements = movements.concat(out.movements);
        lineIssued = out.issueLines;
        qty = out.quantity;
      } else {
        const qs = (Array.isArray(input.quantities) ? input.quantities : []).filter((q) => Number(q?.quantity) > 0);
        if (!qs.length) throw new AppError(`${line.categoryPath}: give a quantity`, 400);
        if (new Set(qs.map((q) => String(q.productDefinitionId))).size !== qs.length) throw new AppError(`${line.categoryPath}: a product is listed twice`, 400);
        qty = round3(qs.reduce((s, q) => s + Number(q.quantity), 0));
        if (qty > cap) throw new AppError(`${line.categoryPath}: ${left(cap)}`, 400);
        for (const q of qs) {
          const product = mine.find((p) => String(p._id) === String(q.productDefinitionId));
          if (!product) throw new AppError(`${line.categoryPath}: that product is not in this category`, 400);
          const out = await StockItemRequestService._issueBatch(request, product, round3(Number(q.quantity)), ctx, session);
          movements = movements.concat(out.movements);
          lineIssued.push(out.issueLine);
        }
      }

      line.issuedQty = round3(line.issuedQty + qty);
      total = round3(total + qty);
      lineIssued.forEach((l) => issueLines.push({ ...l, requestLineId: line._id }));
    }

    await StockItemMovementService.record(movements, session);

    request.issues.push({ at: now, by, lines: issueLines });
    request.issuedQty = round3(request.issuedQty + total);
    return issueLines;
  }

  // The history entry for a request an issue or a line close has just settled.
  static _noteSettled(request, at, byName) {
    if (request.status === ITEM_REQUEST_STATUS.CLOSED) request.history.push({ action: "CLOSED", at, byName, note: "Everything given" });
    else if (request.status === ITEM_REQUEST_STATUS.SHORT_CLOSED)
      request.history.push({ action: "SHORT_CLOSED", at, byName, note: "Everything settled; some item(s) closed short" });
  }

  /*
    Close ONE line the store cannot fill ("router not in stock"): nothing more
    goes out on it, the other lines carry on. What was already given on it
    stays given. Closing the last open line of a request with nothing given
    would be a decline, so it is refused here: use Decline.
  */
  static async closeLine(id, lineId, reason, user, session, dataAccess) {
    const request = await StockItemRequestService._load(id, session, dataAccess);
    if (!isOpen(request)) throw new AppError("This request is no longer open", 400);
    const line = StockItemRequestService._pickLine(request, lineId);
    if (line.closure) throw new AppError(`${line.categoryPath}: already closed`, 400);
    const left = lineRemaining(line);
    if (!(left > 0)) throw new AppError(`${line.categoryPath}: fully issued, nothing left to close`, 400);
    const why = text(reason, 500);
    if (!why) throw new AppError("A reason is required to close an item", 400);
    const othersOpen = request.lines.some((l) => String(l._id) !== String(line._id) && lineRemaining(l) > 0);
    if (!othersOpen && !anythingIssued(request)) throw new AppError("Nothing has been given on this request yet. Decline it instead", 400);
    const before = request.toObject();

    const now = new Date();
    const by = personOf(user);
    line.closure = { reason: why, by, at: now };
    request.status = progressStatus(request);
    if (request.status !== ITEM_REQUEST_STATUS.PENDING) request.closure = { reason: why, by, at: now };
    request.history.push({
      action: "LINE_CLOSED",
      at: now,
      byName: by.name,
      note: `${line.categoryPath}: ${qtyLabel(line, left)} not issued: ${why}`,
    });
    StockItemRequestService._noteSettled(request, now, by.name);
    await request.save({ session });

    await StockAuditLogService.recordAudit({
      entityType: ENTITY_TYPE, entityId: request._id, action: "CLOSE_LINE", actor: user, before, after: request.toObject(), reason: why,
    });
    await StockItemRequestService._notify(request, "LINE_CLOSED", session);
    return request.toObject();
  }

  // End a partly given request: every line still owing is closed, nothing more goes out.
  static async shortClose(id, reason, user, session, dataAccess) {
    const request = await StockItemRequestService._load(id, session, dataAccess);
    if (!isOpen(request) || !anythingIssued(request))
      throw new AppError("Only a request with something already given can be short closed. Decline it if nothing was given", 400);
    const why = text(reason, 500);
    if (!why) throw new AppError("A reason is required to short close", 400);
    const before = request.toObject();

    const now = new Date();
    const by = personOf(user);
    request.lines.forEach((l) => {
      if (lineRemaining(l) > 0) l.closure = { reason: why, by, at: now };
    });
    request.status = ITEM_REQUEST_STATUS.SHORT_CLOSED;
    request.closure = { reason: why, by, at: now };
    request.history.push({ action: "SHORT_CLOSED", at: now, byName: by.name, note: why });
    await request.save({ session });

    await StockAuditLogService.recordAudit({
      entityType: ENTITY_TYPE, entityId: request._id, action: "SHORT_CLOSE", actor: user, before, after: request.toObject(), reason: why,
    });
    await StockItemRequestService._notify(request, "SHORT_CLOSED", session);
    return request.toObject();
  }

  // End a request before anything was given on it. Final: the requester sends
  // a new request if it still needs something.
  static async decline(id, reason, user, session, dataAccess) {
    const request = await StockItemRequestService._load(id, session, dataAccess);
    if (!isOpen(request)) throw new AppError("This request is no longer open", 400);
    if (anythingIssued(request)) throw new AppError("Something has already been given on this request. Short close it instead", 400);
    const why = text(reason, 500);
    if (!why) throw new AppError("A reason is required to decline", 400);
    const before = request.toObject();

    const now = new Date();
    const by = personOf(user);
    request.lines.forEach((l) => {
      if (!l.closure) l.closure = { reason: why, by, at: now };
    });
    request.status = ITEM_REQUEST_STATUS.DECLINED;
    request.closure = { reason: why, by, at: now };
    request.history.push({ action: "DECLINED", at: now, byName: by.name, note: why });
    await request.save({ session });

    await StockAuditLogService.recordAudit({
      entityType: ENTITY_TYPE, entityId: request._id, action: "DECLINE", actor: user, before, after: request.toObject(), reason: why,
    });
    await StockItemRequestService._notify(request, "DECLINED", session);
    return request.toObject();
  }

  // Send the latest webhook for this request again (it failed, or the client lost it).
  static async retryWebhook(id, dataAccess) {
    const request = await StockItemRequestService._load(id, null, dataAccess);
    if (!request.apiClientId) throw new AppError("This request did not come through the API, so there is nobody to notify", 400);
    return StockApiWebhookService.retry({ refId: request._id });
  }

  /* ====================================================================== */
  /* Subscriber items: "what does ORD-101 have"                             */
  /* ====================================================================== */

  // Subscribers holding stock, with how much, over the units the caller's
  // branch scope can see.
  static async subscribersWithItems({ search } = {}, dataAccess) {
    const match = applyDataScope(
      { status: ITEM_STATUS.ASSIGNED, isActive: true, "assignedTo.subscriberId": { $ne: null } },
      dataAccess,
      // Served on item-requests; the units sit in that branch's stock.
      "item-requests"
    );
    if (search) {
      const rx = { $regex: escapeRegex(String(search).trim()), $options: "i" };
      match.$or = [{ "assignedTo.orderId": rx }, { "assignedTo.username": rx }];
    }
    const rows = await StockInventoryItemModel.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$assignedTo.subscriberId",
          orderId: { $last: "$assignedTo.orderId" },
          username: { $last: "$assignedTo.username" },
          serviceType: { $last: "$assignedTo.serviceType" },
          units: { $sum: { $cond: [{ $eq: ["$quantity", null] }, 1, 0] } },
          batchQty: { $sum: { $ifNull: ["$quantity", 0] } },
          lastAssignedAt: { $max: "$assignedTo.assignedAt" },
        },
      },
      { $sort: { lastAssignedAt: -1 } },
      { $limit: 500 },
    ]);
    return rows.map((r) => ({ subscriberId: r._id, ...r, _id: undefined, batchQty: round3(r.batchQty) }));
  }

  static async subscriberItems(subscriberId, dataAccess) {
    if (!mongoose.isValidObjectId(subscriberId)) throw new Error("Subscriber not found");
    const subscriber = await StockSubscriberModel.findById(subscriberId).lean();
    if (!subscriber) throw new Error("Subscriber not found");
    const items = await StockInventoryItemModel.find(
      applyDataScope({ "assignedTo.subscriberId": subscriber._id, status: ITEM_STATUS.ASSIGNED, isActive: true }, dataAccess, "inventory-items")
    )
      .populate({ path: "productDefinitionId", select: "name trackingMethod unit" })
      .populate({ path: "branchId", select: "name" })
      .sort({ "assignedTo.assignedAt": -1 })
      .lean();
    return {
      subscriber,
      items: items.map((it) => ({
        _id: it._id,
        product: it.productDefinitionId,
        branch: it.branchId,
        label: unitLabel(it),
        quantity: it.quantity,
        fieldValues: it.fieldValues,
        source: it.source,
        warranty: it.warranty,
        assignedTo: it.assignedTo,
      })),
    };
  }
}
