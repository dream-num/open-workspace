import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";

/**
 * Account › Interface (U8-4): lets organization administrators choose the workspace's installed interface pack
 * (layout & visual skin) and default color palette (optionally locked for members). Loads when opened.
 */
export const interfacePage: AdminPage = {
  id: "console.interface",
  section: "account",
  name: "Interface",
  messages: "admin",
  order: 16,
  Page: lazy(() => import("./interface")),
};
