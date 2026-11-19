import { createLucideIcon } from "lucide-react";

/*
 * The product glyphs no icon set has. They are drawn on lucide's grid, 24 units with a stroke of 2, so they
 * sit with the glyphs of the other products on the same tile.
 */

const solid = { fill: "currentColor" };

/** Smart Docs: a page of blocks with a spark at its corner. */
export const SmartDoc = createLucideIcon("smart-doc", [
  ["path", { d: "M12 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7", key: "page" }],
  ["path", { d: "M9 13h6", key: "first" }],
  ["path", { d: "M9 17h4", key: "second" }],
  ["path", { ...solid, strokeWidth: "1", d: "M17.5 1.8l1.2 3 3 1.2-3 1.2-1.2 3-1.2-3-3-1.2 3-1.2z", key: "spark" }],
]);

/** Whiteboard: what lies on one. A note, a shape and a line drawn by hand. */
export const Whiteboard = createLucideIcon("whiteboard", [
  ["rect", { ...solid, stroke: "none", x: "3", y: "3", width: "9.5", height: "9.5", rx: "2.2", key: "note" }],
  ["circle", { cx: "17.6", cy: "7.75", r: "3.4", key: "shape" }],
  ["path", { d: "M3.5 19c1.8-4.6 4-4.6 5.6-1.4 1.5 3 3.4 3 4.9-.6 1.6-3.8 3.9-4 6.5-.8", key: "line" }],
]);
