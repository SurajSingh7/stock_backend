import express from "express";
import {
  logApiRequest,
  authenticateApiKey,
  requireApiScope,
} from "../middlewares/stock.public.api.middleware.js";
import C from "../controllers/stock.public.api.controller.js";
import { buildPublicApiSpec, publicApiDocsHtml } from "../config/public.api.openapi.js";

/*
  Public API v1, for API clients managed under Administration → API Access.
  Mounted at /api/public/v1 (app.js).

    GET    /docs, /openapi.json      documentation, no key needed
    GET    /branches                 branches: READ
    GET    /branches/:id             branches: READ
    GET    /categories               categories: READ
    GET    /categories/tree          categories: READ
    GET    /categories/:id           categories: READ
    POST   /categories               categories: CREATE
    PUT    /categories/:id           categories: UPDATE
    DELETE /categories/:id           categories: DELETE
    GET    /item-requests/categories item-requests: READ   what can be requested, with units
    GET    /item-requests            item-requests: READ   ?orderId= &status=
    POST   /item-requests            item-requests: CREATE ISSUE only
    GET    /item-requests/:id        item-requests: READ   id or request number

  The store's later changes to a request are PUSHED to the client's webhook
  (services/stock.api.webhook.service.js), so polling is not needed.

  Every route except the docs goes through logApiRequest → authenticateApiKey
  → requireApiScope. Adding a module: its routes here, an entry in
  config/public.api.catalog.js, and its paths in config/public.api.openapi.js.

  Separate from /internal (HRMS's single .env key), which keeps working as
  before. The old /api/v1/external route was removed in 2026-12: the NOC
  website uses this API instead.
*/
const router = express.Router();

// The docs describe the endpoints; they hand out no data and need no key.
router.get("/openapi.json", (req, res) => {
  // Relative server URL: right behind a proxy too, where req.protocol/host may
  // be the proxy's view rather than the address the partner used.
  res.json(buildPublicApiSpec(req.baseUrl));
});
router.get("/docs", (req, res) => {
  res.type("html").send(publicApiDocsHtml(`${req.baseUrl}/openapi.json`));
});

router.use(logApiRequest, authenticateApiKey);

router.get("/branches", requireApiScope("branches", "READ"), C.listBranches);
router.get("/branches/:id", requireApiScope("branches", "READ"), C.getBranch);

// Static segment before /:id.
router.get("/categories/tree", requireApiScope("categories", "READ"), C.categoryTree);
router.get("/categories", requireApiScope("categories", "READ"), C.listCategories);
router.get("/categories/:id", requireApiScope("categories", "READ"), C.getCategory);
router.post("/categories", requireApiScope("categories", "CREATE"), C.createCategory);
router.put("/categories/:id", requireApiScope("categories", "UPDATE"), C.updateCategory);
router.delete("/categories/:id", requireApiScope("categories", "DELETE"), C.deleteCategory);

// Item requests: static segment before /:id.
router.get("/item-requests/categories", requireApiScope("item-requests", "READ"), C.requestableCategories);
router.get("/item-requests", requireApiScope("item-requests", "READ"), C.listItemRequests);
router.post("/item-requests", requireApiScope("item-requests", "CREATE"), C.createItemRequest);
router.get("/item-requests/:id", requireApiScope("item-requests", "READ"), C.getItemRequest);

// Unknown path under the public API: answered here, after the key check, so
// probing for routes still needs a valid key and is logged.
router.use((req, res) => res.status(404).json({ success: false, code: "NOT_FOUND", message: "Route not found" }));

export default router;
