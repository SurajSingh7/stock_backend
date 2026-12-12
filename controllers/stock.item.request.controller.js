import { getLogger } from "../helpers/logger.helper.js";
import { paginate, paginateReturn } from "../helpers/pagination.helper.js";
import { inTransaction, handled, actingUser } from "../helpers/controller.transaction.helper.js";
import StockItemRequestService from "../services/stock.item.request.service.js";

const log = getLogger(import.meta.url);

/*
  Store side: the Item Requests screens of this app. The requester side (the
  NOC website) is the public API: controllers/stock.public.api.controller.js.
*/
export default class StockItemRequestController {
  static list = handled(log, "Item requests fetched successfully", async (req) => {
    const { page, limit } = paginate(req.query);
    const { data, total } = await StockItemRequestService.list(req.query, req.dataAccess);
    return paginateReturn(data, total, page, limit);
  });

  static statusCounts = handled(log, "Item request counts fetched successfully", (req) =>
    StockItemRequestService.statusCounts(req.query, req.dataAccess)
  );

  static getById = handled(log, "Item request fetched successfully", (req) =>
    StockItemRequestService.getById(req.params.id, req.dataAccess)
  );

  static availableUnits = handled(log, "Available units fetched successfully", (req) =>
    StockItemRequestService.availableUnits(
      req.params.id,
      { lineId: req.query.lineId, search: req.query.search, productId: req.query.productId },
      req.dataAccess
    )
  );

  static closeLine = inTransaction(log, "Item closed on the request", (req, session) =>
    StockItemRequestService.closeLine(req.params.id, req.params.lineId, req.body?.reason, actingUser(req), session, req.dataAccess)
  );

  static issue = inTransaction(log, "Items issued", (req, session) =>
    StockItemRequestService.issue(req.params.id, req.body, actingUser(req), session, req.dataAccess)
  );

  static shortClose = inTransaction(log, "Item request short closed", (req, session) =>
    StockItemRequestService.shortClose(req.params.id, req.body?.reason, actingUser(req), session, req.dataAccess)
  );

  static decline = inTransaction(log, "Item request declined", (req, session) =>
    StockItemRequestService.decline(req.params.id, req.body?.reason, actingUser(req), session, req.dataAccess)
  );

  static retryWebhook = handled(log, "Notice queued to send again", (req) =>
    StockItemRequestService.retryWebhook(req.params.id, req.dataAccess)
  );

  static subscribersWithItems = handled(log, "Subscribers fetched successfully", (req) =>
    StockItemRequestService.subscribersWithItems({ search: req.query.search }, req.dataAccess)
  );

  static subscriberItems = handled(log, "Subscriber items fetched successfully", (req) =>
    StockItemRequestService.subscriberItems(req.params.subscriberId, req.dataAccess)
  );
}
