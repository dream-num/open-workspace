import type { OfficeKind } from "../model";
import type { ProductModule } from "./session";

/**
 * One entry per product. Each module is its own chunk and loads when a file of that kind opens,
 * so the workspace home never pays for an editor it does not show.
 */
// Each module is typed against its own session; the shell only uses the shared `EditorSession` surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const products: Record<OfficeKind, () => Promise<ProductModule<any>>> = {
  doc: () => import("./doc"),
  smartdoc: () => import("./smartdoc"),
  sheet: () => import("./sheet"),
  slide: () => import("./slide"),
  base: () => import("./base"),
  board: () => import("./board"),
  pdf: () => import("./pdf"),
};
