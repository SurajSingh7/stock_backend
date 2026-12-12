import mongoose from "mongoose";
import { successResponseHandler, errorResponseHandler } from "../helpers/response.helper.js";
import { inTransaction, handled } from "../helpers/controller.transaction.helper.js";
import { paginate, paginateReturn } from "../helpers/pagination.helper.js";
import { getLogger } from "../helpers/logger.helper.js";
import { allowedBranchIds } from "../middlewares/stock.public.api.middleware.js";
import StockBranchModel from "../models/stock.branch.model.js";
import StockCategoryService from "../services/stock.category.service.js";
import StockItemRequestService from "../services/stock.item.request.service.js";
import { ITEM_REQUEST_CHANNEL } from "../constants/stock.enums.js";
import { AppError } from "../helpers/response.helper.js";
import { validateCreateCategory, validateUpdateCategory } from "../validators/stock.validator.js";
import { CATEGORY_TYPES_ARRAY } from "../constants/stock.enums.js";

const log = getLogger(import.meta.url);

/*
  The public API (/api/public/v1), for API clients.

  The work is done by the SAME services the app's own screens use, so a
  category created here obeys every rule one created on the Category page
  does (unique name, LEAF has no children, only an empty GROUP deletes) and
  lands in History / Audit Log under "API: <client>".

  What goes OUT is shaped here, deliberately: a partner gets `id` and the
  fields named below, never the raw document. Internal fields can then change
  without breaking anyone. Anything added to a shape is fine; renaming or
  removing a field is a breaking change, and needs a /v2.
*/

/* ── Public shapes ───────────────────────────────────────────────────────── */

const branchOut = (b) => ({
  id: String(b._id),
  name: b.name,
  code: b.code,
  address: b.address || "",
  city: b.city || "",
  state: b.state || "",
  stateCode: b.stateCode || "",
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
});

const categoryOut = (c) => ({
  id: String(c._id),
  name: c.name,
  description: c.description || "",
  type: c.type, // GROUP | LEAF
  parentId: c.parentId ? String(c.parentId) : null,
  ...(c.displayPath !== undefined && { fullPath: c.displayPath }),
  sortOrder: c.sortOrder ?? 0,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const categoryNodeOut = (c) => ({ ...categoryOut(c), children: (c.children || []).map(categoryNodeOut) });

const plain = (doc) => (doc?.toObject ? doc.toObject() : doc);

// A malformed id is answered as "not found", the same as an unknown one: the
// partner's program only has to handle one case.
const assertId = (id, what) => {
  if (!mongoose.isValidObjectId(id)) throw new Error(`${what} not found`);
};

/* ── Branches ────────────────────────────────────────────────────────────── */

const branchFilter = (req) => {
  const filter = { isActive: true };
  const allowed = allowedBranchIds(req);
  if (allowed) filter._id = { $in: allowed.map((id) => new mongoose.Types.ObjectId(id)) };
  return filter;
};

export default class StockPublicApiController {
  static listBranches = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const filter = branchFilter(req);
      const search = String(req.query.search || "").trim();
      if (search) {
        const rx = { $regex: StockCategoryService.escapeRegex(search), $options: "i" };
        filter.$or = [{ name: rx }, { code: rx }, { city: rx }];
      }
      const [rows, total] = await Promise.all([
        StockBranchModel.find(filter).sort({ name: 1 }).skip(skip).limit(limit).lean(),
        StockBranchModel.countDocuments(filter),
      ]);
      successResponseHandler(res, paginateReturn(rows.map(branchOut), total, page, limit), "Branches fetched");
    } catch (error) {
      log.error("Public API: list branches failed", error);
      errorResponseHandler(res, error);
    }
  };

  static getBranch = handled(log, "Branch fetched", async (req) => {
    assertId(req.params.id, "Branch");
    // Outside the client's branches reads as "not found": a 403 would confirm it exists.
    const branch = await StockBranchModel.findOne({ $and: [branchFilter(req), { _id: req.params.id }] }).lean();
    if (!branch) throw new Error("Branch not found");
    return branchOut(branch);
  });

  /* ── Categories ────────────────────────────────────────────────────────── */

  static listCategories = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const type = req.query.type ? String(req.query.type).toUpperCase() : undefined;
      if (type && !CATEGORY_TYPES_ARRAY.includes(type)) {
        throw new Error(`type must be one of: ${CATEGORY_TYPES_ARRAY.join(", ")}`);
      }
      const search = String(req.query.search || "").trim();
      const { data, total } = await StockCategoryService.getCategoriesFlat({
        skip,
        limit,
        type,
        search: search ? StockCategoryService.escapeRegex(search) : undefined,
        showInactive: false,
      });
      successResponseHandler(res, paginateReturn(data.map(categoryOut), total, page, limit), "Categories fetched");
    } catch (error) {
      log.error("Public API: list categories failed", error);
      errorResponseHandler(res, error);
    }
  };

  static categoryTree = handled(log, "Category tree fetched", async () => {
    const roots = await StockCategoryService.getCategoryTree(false);
    return roots.map(categoryNodeOut);
  });

  static getCategory = handled(log, "Category fetched", async (req) => {
    assertId(req.params.id, "Category");
    const c = await StockCategoryService.getCategoryById(req.params.id);
    return { ...categoryOut(c), children: (c.children || []).map(categoryOut) };
  });

  static createCategory = inTransaction(
    log,
    "Category created",
    async (req, session) => {
      const { name, description, type, parentId } = req.body || {};
      const body = { name, description, type: type ? String(type).toUpperCase() : type, parentId: parentId || null };
      validateCreateCategory(body);
      if (body.parentId) assertId(body.parentId, "Parent category");
      const created = await StockCategoryService.createCategory(body, req.user, session);
      return categoryOut(plain(created));
    },
    { status: 201 }
  );

  static updateCategory = inTransaction(log, "Category updated", async (req, session) => {
    assertId(req.params.id, "Category");
    const { name, description, type } = req.body || {};
    const body = { name, ...(description !== undefined && { description }), ...(type !== undefined && { type }) };
    validateUpdateCategory(body);
    const updated = await StockCategoryService.updateCategory(req.params.id, body, req.user, session);
    return categoryOut(plain(updated));
  });

  static deleteCategory = inTransaction(log, "Category deleted", async (req, session) => {
    assertId(req.params.id, "Category");
    const deleted = await StockCategoryService.softDeleteCategory(req.params.id, req.user, session);
    return { id: String(deleted._id), deleted: true };
  });

  /* ── Item requests (the NOC website) ───────────────────────────────────────
     Every request is recorded against the API client that sent it: only that
     client reads it back, and its webhook hears about every change. */

  // Leaf categories that can be requested, each with the unit its quantity counts.
  static requestableCategories = handled(log, "Requestable categories fetched", async () => {
    const rows = await StockItemRequestService.catalogCategories();
    return rows.map((c) => ({
      id: String(c._id),
      name: c.name,
      path: c.path,
      unit: c.unit, // pieces | meter
      wholeNumbersOnly: c.trackingMethod === "individual",
    }));
  });

  static createItemRequest = inTransaction(
    log,
    "Item request created",
    async (req, session) => {
      const body = req.body || {};
      const allowed = allowedBranchIds(req);
      if (allowed && !allowed.includes(String(body.branchId))) {
        throw new AppError("This key is not allowed to request stock from that branch", 403);
      }
      return StockItemRequestService.createRequest(body, ITEM_REQUEST_CHANNEL.EXTERNAL_API, session, {
        apiClientId: req.apiClient._id,
      });
    },
    { status: 201 }
  );

  static listItemRequests = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const { data, total } = await StockItemRequestService.listForRequester({
        channel: ITEM_REQUEST_CHANNEL.EXTERNAL_API,
        apiClientId: req.apiClient._id,
        orderId: req.query.orderId,
        status: req.query.status,
        skip,
        limit,
      });
      successResponseHandler(res, paginateReturn(data, total, page, limit), "Item requests fetched");
    } catch (error) {
      log.error("Public API: list item requests failed", error);
      errorResponseHandler(res, error);
    }
  };

  // By id or by request number.
  static getItemRequest = handled(log, "Item request fetched", (req) =>
    StockItemRequestService.getForRequester(req.params.id, ITEM_REQUEST_CHANNEL.EXTERNAL_API, { apiClientId: req.apiClient._id })
  );
}
