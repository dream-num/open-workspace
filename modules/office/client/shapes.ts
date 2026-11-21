import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";

/** The shapes offered in the Insert menus of Sheets, Docs and Slides. The SDK's own panels offer the full set. */
export const shapes = [
  { type: ShapeTypeEnum.Rect, label: "Rectangle" }, { type: ShapeTypeEnum.RoundRect, label: "Rounded rectangle" },
  { type: ShapeTypeEnum.Ellipse, label: "Ellipse" }, { type: ShapeTypeEnum.Triangle, label: "Triangle" },
  { type: ShapeTypeEnum.Diamond, label: "Diamond" }, { type: ShapeTypeEnum.RightArrow, label: "Right arrow" },
  { type: ShapeTypeEnum.Star5, label: "Star" }, { type: ShapeTypeEnum.Line, label: "Line" },
];
