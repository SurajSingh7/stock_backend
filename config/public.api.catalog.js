/*
  What the public API (/api/public/v1) exposes — the one list both sides read:
  the admin's permission grid shows exactly these rows, and the server refuses
  to save a permission that is not in here.

  Adding a module to the public API = its routes in routes/public.api.routes.js
  + one entry here. Nothing else lists modules.

  Separate from the Access Control modules on purpose: those describe screens
  for signed-in people (VIEW_MENU, REORDER, TOGGLE_TYPE…). A partner gets a
  small, stable contract instead — READ / CREATE / UPDATE / DELETE.
*/
export const PUBLIC_API_ACTIONS = ["READ", "CREATE", "UPDATE", "DELETE"];

export const PUBLIC_API_MODULES = [
  {
    key: "branches",
    label: "Branches",
    description: "Our branches — where stock is held.",
    actions: ["READ"],
  },
  {
    key: "categories",
    label: "Categories",
    description: "Category tree. Delete only removes an empty GROUP.",
    actions: ["READ", "CREATE", "UPDATE", "DELETE"],
  },
  {
    key: "item-requests",
    label: "Item Requests",
    description: "Ask the store to issue stock to a subscriber (ISSUE), and read your requests back.",
    actions: ["READ", "CREATE"],
  },
];

const BY_KEY = new Map(PUBLIC_API_MODULES.map((m) => [m.key, m]));

export const publicApiModule = (key) => BY_KEY.get(key) || null;
