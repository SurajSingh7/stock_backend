import { successResponseHandler, errorResponseHandler } from "../helpers/response.helper.js";
import { handled, actingUser } from "../helpers/controller.transaction.helper.js";
import { paginate, paginateReturn } from "../helpers/pagination.helper.js";
import { getLogger } from "../helpers/logger.helper.js";
import StockApiClientService from "../services/stock.api.client.service.js";

const log = getLogger(import.meta.url);

/* Administration → API Access. Every route is authenticate + requireAdmin. */
export default class StockApiClientController {
  static catalog = handled(log, "API catalog fetched", () => StockApiClientService.catalog());

  static list = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const { search, type, status } = req.query;
      const { data, total, counts } = await StockApiClientService.list({ search, type, status, skip, limit });
      successResponseHandler(res, { ...paginateReturn(data, total, page, limit), meta: { counts } }, "API clients fetched");
    } catch (error) {
      log.error("Failed to list API clients", error);
      errorResponseHandler(res, error);
    }
  };

  static getById = handled(log, "API client fetched", (req) => StockApiClientService.getById(req.params.id));

  static create = async (req, res) => {
    try {
      const data = await StockApiClientService.create(req.body || {}, actingUser(req));
      successResponseHandler(res, data, "API client created", 201);
    } catch (error) {
      log.error("Failed to create API client", error);
      errorResponseHandler(res, error);
    }
  };

  static update = handled(log, "API client updated", (req) =>
    StockApiClientService.update(req.params.id, req.body || {}, actingUser(req))
  );

  static setStatus = handled(log, "API client status changed", (req) =>
    StockApiClientService.setStatus(req.params.id, req.body?.status, req.body?.reason, actingUser(req))
  );

  static createKey = async (req, res) => {
    try {
      const data = await StockApiClientService.createKey(req.params.id, req.body || {}, actingUser(req));
      // The key is in this one answer and nowhere else: keep it out of caches.
      res.set("Cache-Control", "no-store");
      successResponseHandler(res, data, "API key generated", 201);
    } catch (error) {
      log.error("Failed to generate API key", error);
      errorResponseHandler(res, error);
    }
  };

  static renameKey = handled(log, "API key renamed", (req) =>
    StockApiClientService.renameKey(req.params.id, req.params.keyId, req.body?.name, actingUser(req))
  );

  static revokeKey = handled(log, "API key revoked", (req) =>
    StockApiClientService.revokeKey(req.params.id, req.params.keyId, req.body?.reason, actingUser(req))
  );

  static webhookTest = handled(log, "Webhook test sent", (req) => StockApiClientService.sendWebhookTest(req.params.id, actingUser(req)));

  static webhookDeliveries = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const { data, total } = await StockApiClientService.webhookDeliveries(req.params.id, { skip, limit });
      successResponseHandler(res, paginateReturn(data, total, page, limit), "Webhook deliveries fetched");
    } catch (error) {
      log.error("Failed to fetch webhook deliveries", error);
      errorResponseHandler(res, error);
    }
  };

  static retryWebhookDelivery = handled(log, "Queued to send again", (req) =>
    StockApiClientService.retryWebhookDelivery(req.params.id, req.params.deliveryId)
  );

  static usage = handled(log, "API usage fetched", (req) => StockApiClientService.usage(req.params.id));

  static logs = async (req, res) => {
    try {
      const { page, limit, skip } = paginate(req.query);
      const { clientId, status, method, search, from, to } = req.query;
      const { data, total } = await StockApiClientService.logs({
        clientId,
        statusClass: status,
        method,
        search,
        from,
        to,
        skip,
        limit,
      });
      successResponseHandler(res, paginateReturn(data, total, page, limit), "API logs fetched");
    } catch (error) {
      log.error("Failed to fetch API logs", error);
      errorResponseHandler(res, error);
    }
  };
}
