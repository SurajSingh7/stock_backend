/*
  OpenAPI 3 description of the public API: what /api/public/v1/docs renders
  and /api/public/v1/openapi.json serves. Written by hand, next to the routes
  it describes (routes/public.api.routes.js); change both together.
*/

const errorRef = { $ref: "#/components/schemas/Error" };
const err = (description) => ({ description, content: { "application/json": { schema: errorRef } } });

const ok = (description, dataSchema, { paginated = false } = {}) => ({
  description,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          success: { type: "boolean", example: true },
          message: { type: "string" },
          data: dataSchema,
          ...(paginated && { pagination: { $ref: "#/components/schemas/Pagination" } }),
        },
      },
    },
  },
});

const common = {
  401: err("Key missing, invalid, revoked or expired"),
  403: err("Not allowed: permission, suspended client, IP, or a test key trying to write"),
  429: err("Rate limit reached; see the Retry-After header"),
};

const idParam = (what) => ({ name: "id", in: "path", required: true, schema: { type: "string" }, description: `${what} id` });
const pageParams = [
  { name: "page", in: "query", schema: { type: "integer", minimum: 1, default: 1 } },
  { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
  { name: "search", in: "query", schema: { type: "string" } },
];

export const buildPublicApiSpec = (serverUrl) => ({
  openapi: "3.0.3",
  info: {
    title: "Wibro Stock: Public API",
    version: "1.0.0",
    description: [
      "Server-to-server API. Never call it from a browser or a mobile app: a key in front-end code is a key everybody has.",
      "",
      "**Authentication**: send your key on every request as `Authorization: Bearer wib_live_...` (or `x-api-key`).",
      "",
      "**Test keys** (`wib_test_...`) read the real data but cannot create, update or delete.",
      "",
      "**Errors** come as `{ success: false, message, code? }`. `code` is stable; `message` is for people and may change.",
      "Auth codes: `API_KEY_MISSING`, `API_KEY_INVALID`, `API_KEY_REVOKED`, `API_KEY_EXPIRED`, `CLIENT_SUSPENDED`,",
      "`IP_NOT_ALLOWED`, `RATE_LIMITED`, `PERMISSION_DENIED`, `TEST_KEY_READ_ONLY`.",
      "",
      "**Rate limit**: every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`.",
      "",
      "**Versioning**: fields may be ADDED to v1 at any time; nothing is renamed or removed without a v2.",
      "",
      "## Item requests and the webhook",
      "",
      "1. `GET /branches` and `GET /item-requests/categories` fill your form (category `unit` is `pieces` or `meter`).",
      "2. `POST /item-requests` sends an ISSUE request; the answer is the request (status `PENDING`) plus `warnings`",
      "   (e.g. the same category already pending for this subscriber). Warnings never block.",
      "3. The store works on it. **Every change is POSTed to your webhook URL** (set in our API Access screen), so you do not poll.",
      "",
      "Statuses: `PENDING` (also when partly given: compare `issuedQty` / `requestedQty`), `CLOSED` (everything given),",
      "`SHORT_CLOSED` (some given, rest closed by the store, see `closure.reason`), `DECLINED` (nothing given, see `closure.reason`).",
      "Only the store ends a request; for more items, send a new request.",
      "",
      "**Webhook call to you**: `POST <your url>` with headers `x-api-key: <the key you gave us>`, `X-Wibro-Event` (`ISSUED`,",
      "`LINE_CLOSED`, `SHORT_CLOSED`, `DECLINED`, `TEST`), `X-Wibro-Delivery` (same on every retry: use it to ignore duplicates)",
      "and `X-Wibro-Signature: sha256=<HMAC-SHA256 of the raw body, keyed with your key>`.",
      "Body: `{ event, deliveryId, sentAt, data }`, where `data` is the full request exactly as `GET /item-requests/{id}` returns it.",
      "Answer any **2xx** within 10 s. Otherwise we retry after 1 min, 5 min, 30 min and 2 h.",
      "`data.sequence` only grows: keep the highest per request and ignore a lower one (a late retry).",
    ].join("\n"),
  },
  servers: [{ url: serverUrl }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", description: "Your API key, e.g. wib_live_..." },
    },
    schemas: {
      Error: {
        type: "object",
        properties: {
          success: { type: "boolean", example: false },
          code: { type: "string", example: "PERMISSION_DENIED" },
          message: { type: "string" },
        },
      },
      Pagination: {
        type: "object",
        properties: {
          page: { type: "integer" },
          limit: { type: "integer" },
          total: { type: "integer" },
          totalPages: { type: "integer" },
          hasNextPage: { type: "boolean" },
          hasPrevPage: { type: "boolean" },
        },
      },
      Branch: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string", example: "Patna HO" },
          code: { type: "string", example: "PAT" },
          address: { type: "string" },
          city: { type: "string" },
          state: { type: "string" },
          stateCode: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Category: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string", example: "ONT" },
          description: { type: "string" },
          type: { type: "string", enum: ["GROUP", "LEAF"], description: "GROUP holds categories; LEAF holds products" },
          parentId: { type: "string", nullable: true },
          fullPath: { type: "string", example: "Network / Fiber / ONT" },
          sortOrder: { type: "integer" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      RequestableCategory: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string", example: "ONT" },
          path: { type: "string", example: "Network / Fiber / ONT" },
          unit: { type: "string", enum: ["pieces", "meter"] },
          wholeNumbersOnly: { type: "boolean", description: "true when units are counted one by one (no 1.5)" },
        },
      },
      ItemRequest: {
        type: "object",
        properties: {
          id: { type: "string" },
          requestNumber: { type: "string", example: "REQ-2026-0042" },
          type: { type: "string", enum: ["ISSUE"] },
          status: { type: "string", enum: ["PENDING", "CLOSED", "SHORT_CLOSED", "DECLINED"] },
          sequence: { type: "integer", description: "Grows with every change; ignore a copy with a lower one" },
          branch: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
          subscriber: {
            type: "object",
            properties: { orderId: { type: "string" }, username: { type: "string" }, serviceType: { type: "string" }, extraFields: { type: "object" } },
          },
          requestedBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
          remarks: { type: "string" },
          lines: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                categoryId: { type: "string" },
                category: { type: "string", example: "Network / Fiber / ONT" },
                unit: { type: "string", enum: ["pieces", "meter"] },
                requestedQty: { type: "number" },
                issuedQty: { type: "number" },
                remainingQty: { type: "number" },
                status: { type: "string", enum: ["PENDING", "PARTIAL", "DONE", "CLOSED"] },
                closedReason: { type: "string", nullable: true },
                issued: { type: "array", items: { type: "object", properties: { productName: { type: "string" }, quantity: { type: "number" } } } },
              },
            },
          },
          requestedQty: { type: "number" },
          issuedQty: { type: "number" },
          issues: {
            type: "array",
            description: "Each handover by the store, with serial numbers / batch refs in units",
            items: {
              type: "object",
              properties: {
                at: { type: "string", format: "date-time" },
                byName: { type: "string" },
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      lineId: { type: "string" },
                      category: { type: "string" },
                      productName: { type: "string" },
                      quantity: { type: "number" },
                      units: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
          closure: {
            type: "object",
            nullable: true,
            description: "Why the store ended it (Short Close / Decline)",
            properties: { reason: { type: "string" }, at: { type: "string", format: "date-time" }, byName: { type: "string" } },
          },
          history: {
            type: "array",
            items: { type: "object", properties: { action: { type: "string" }, at: { type: "string", format: "date-time" }, byName: { type: "string" }, note: { type: "string" } } },
          },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      CategoryNode: {
        allOf: [
          { $ref: "#/components/schemas/Category" },
          { type: "object", properties: { children: { type: "array", items: { $ref: "#/components/schemas/CategoryNode" } } } },
        ],
      },
    },
  },
  tags: [
    { name: "Branches", description: "Needs branches: READ" },
    { name: "Categories", description: "Needs categories: READ / CREATE / UPDATE / DELETE" },
    { name: "Item Requests", description: "Needs item-requests: READ / CREATE. Changes come to your webhook." },
  ],
  paths: {
    "/item-requests/categories": {
      get: {
        tags: ["Item Requests"],
        summary: "What can be requested",
        description: "Leaf categories with active products, each with the unit its quantity counts.",
        responses: { 200: ok("Categories", { type: "array", items: { $ref: "#/components/schemas/RequestableCategory" } }), ...common },
      },
    },
    "/item-requests": {
      get: {
        tags: ["Item Requests"],
        summary: "Your requests",
        parameters: [
          { name: "orderId", in: "query", schema: { type: "string" }, description: "One subscriber's requests" },
          { name: "status", in: "query", schema: { type: "string", enum: ["PENDING", "CLOSED", "SHORT_CLOSED", "DECLINED"] } },
          { name: "page", in: "query", schema: { type: "integer", default: 1 } },
          { name: "limit", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
        ],
        responses: { 200: ok("Requests", { type: "array", items: { $ref: "#/components/schemas/ItemRequest" } }, { paginated: true }), ...common },
      },
      post: {
        tags: ["Item Requests"],
        summary: "Send an ISSUE request",
        description: "Up to 20 categories. The same category twice is added up. Never blocked by an older pending request: you get a warning instead.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["subscriber", "branchId", "items"],
                properties: {
                  subscriber: {
                    type: "object",
                    required: ["orderId"],
                    properties: {
                      orderId: { type: "string", example: "ORD-4521" },
                      username: { type: "string", example: "ramesh.k" },
                      name: { type: "string", example: "Ramesh Kumar" },
                      serviceType: { type: "string", example: "Fiber" },
                      extraFields: { type: "object", description: "Any other plain text fields (mobile, address, plan…)" },
                    },
                  },
                  branchId: { type: "string", description: "From GET /branches" },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["categoryId", "quantity"],
                      properties: { categoryId: { type: "string" }, quantity: { type: "number", example: 2 } },
                    },
                  },
                  requestedBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string", example: "Priya (NOC)" } } },
                  remarks: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          201: ok("Created", {
            allOf: [
              { $ref: "#/components/schemas/ItemRequest" },
              { type: "object", properties: { warnings: { type: "array", items: { type: "string" } } } },
            ],
          }),
          400: err("Invalid input (category, quantity, branch…)"),
          ...common,
        },
      },
    },
    "/item-requests/{id}": {
      get: {
        tags: ["Item Requests"],
        summary: "One request",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Request id or number (REQ-2026-0042)" }],
        responses: { 200: ok("Request", { $ref: "#/components/schemas/ItemRequest" }), 404: err("Not found"), ...common },
      },
    },
    "/branches": {
      get: {
        tags: ["Branches"],
        summary: "List active branches",
        description: "Only the branches your client is allowed to see.",
        parameters: pageParams,
        responses: { 200: ok("Branches", { type: "array", items: { $ref: "#/components/schemas/Branch" } }, { paginated: true }), ...common },
      },
    },
    "/branches/{id}": {
      get: {
        tags: ["Branches"],
        summary: "One branch",
        parameters: [idParam("Branch")],
        responses: { 200: ok("Branch", { $ref: "#/components/schemas/Branch" }), 404: err("Not found"), ...common },
      },
    },
    "/categories": {
      get: {
        tags: ["Categories"],
        summary: "List categories (flat)",
        parameters: [...pageParams, { name: "type", in: "query", schema: { type: "string", enum: ["GROUP", "LEAF"] } }],
        responses: { 200: ok("Categories", { type: "array", items: { $ref: "#/components/schemas/Category" } }, { paginated: true }), ...common },
      },
      post: {
        tags: ["Categories"],
        summary: "Create a category",
        description: "Names are unique (ignoring case). A LEAF cannot have children, so parentId must be a GROUP.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name", "type"],
                properties: {
                  name: { type: "string" },
                  description: { type: "string" },
                  type: { type: "string", enum: ["GROUP", "LEAF"] },
                  parentId: { type: "string", nullable: true, description: "A GROUP's id; leave out for a top-level category" },
                },
              },
            },
          },
        },
        responses: {
          201: ok("Created", { $ref: "#/components/schemas/Category" }),
          400: err("Invalid input"),
          409: err("A category with this name already exists"),
          ...common,
        },
      },
    },
    "/categories/tree": {
      get: {
        tags: ["Categories"],
        summary: "Whole category tree",
        responses: { 200: ok("Tree", { type: "array", items: { $ref: "#/components/schemas/CategoryNode" } }), ...common },
      },
    },
    "/categories/{id}": {
      get: {
        tags: ["Categories"],
        summary: "One category, with its direct children",
        parameters: [idParam("Category")],
        responses: { 200: ok("Category", { $ref: "#/components/schemas/CategoryNode" }), 404: err("Not found"), ...common },
      },
      put: {
        tags: ["Categories"],
        summary: "Rename / change description",
        description: "type cannot be changed.",
        parameters: [idParam("Category")],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["name"], properties: { name: { type: "string" }, description: { type: "string" } } },
            },
          },
        },
        responses: { 200: ok("Updated", { $ref: "#/components/schemas/Category" }), 400: err("Invalid input"), 404: err("Not found"), 409: err("Name taken"), ...common },
      },
      delete: {
        tags: ["Categories"],
        summary: "Delete an empty GROUP",
        description: "LEAF categories and GROUPs that still have children cannot be deleted.",
        parameters: [idParam("Category")],
        responses: {
          200: ok("Deleted", { type: "object", properties: { id: { type: "string" }, deleted: { type: "boolean" } } }),
          400: err("Not deletable"),
          404: err("Not found"),
          ...common,
        },
      },
    },
  },
});

/* Swagger UI from a pinned CDN build, so the server needs no extra package. */
export const publicApiDocsHtml = (specUrl) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Wibro Stock: Public API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css" />
  <style>body{margin:0} .topbar{display:none}</style>
</head>
<body>
  <div id="docs"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js" crossorigin></script>
  <script>
    window.ui = SwaggerUIBundle({ url: ${JSON.stringify(specUrl)}, dom_id: "#docs", persistAuthorization: false, tryItOutEnabled: false });
  </script>
</body>
</html>`;
