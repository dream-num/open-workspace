import {
  BoardBackgroundType, BoardConnectorSiteBySide, createBoardContainerElement, createBoardConnectorElement, createBoardImageElement,
  createBoardShapeElement, createBoardStickyElement, createBoardTextBoxShapeElement,
  type IBoardConnectorEndpoint, type IBoardData, type IBoardPageElement,
} from "@univerjs-pro/boards";
import { BooleanNumber, HorizontalAlign, ImageSourceType, VerticalAlign } from "@univerjs/core";
import { applyShapeTextStyle, applyTextToShapeText, ShapeFillEnum, ShapeLineTypeEnum } from "@univerjs-pro/engine-shape";
import { printedPhoto, type Photograph } from "./starter-photos";

export type Surface = ReturnType<typeof surface>;
type Side = keyof typeof BoardConnectorSiteBySide;

export const ink = "#16213a";
export const paper = "#ffffff";
export const notes = ["#fff190", "#a6eccd", "#ffd0c4", "#c8ccff", "#ffbe6c", "#a8e0ff"];

export function surface(data: IBoardData, name: string, background: string) {
  const page = data.pages[data.pageOrder[0]];
  page.name = name;
  page.background = { type: BoardBackgroundType.Solid, color: background };
  const context = document.createElement("canvas").getContext("2d")!;

  let parentId: string | undefined;

  function group(title: string, left: number, top: number, width: number, height: number, fillColor: string, draw: () => void) {
    const element = createBoardContainerElement({ title, left, top, width, height, fillColor, strokeColor: fillColor });
    element.containerData.titlePosition = "inside";
    element.containerData.style = { titleStyle: { bold: true, color: ink, fontSize: 16 } };
    const outer = parentId;
    parentId = add(element);
    draw();
    parentId = outer;
  }

  function add(element: IBoardPageElement) {
    if (parentId) {
      // The SDK stores child bounds relative to the container, connector endpoints in board coordinates.
      element.parentId = parentId;
      const parent = page.elements[parentId].transform;
      element.transform.left = (element.transform.left ?? 0) - (parent.left ?? 0);
      element.transform.top = (element.transform.top ?? 0) - (parent.top ?? 0);
    }
    page.elements[element.id] = element;
    page.elementOrder.push(element.id);
    return element.id;
  }

  function box(x: number, y: number, width: number, height: number, fill: string, text = "", size = 14, color = ink, type = "rect", bold = true) {
    const bounds = { left: x, top: y, width, height };
    const shape = type === "sticky"
      ? createBoardStickyElement({ ...bounds, fillColor: fill })
      : createBoardShapeElement({ ...bounds, shapeType: type, fillColor: fill, strokeWidth: 0 });
    shape.shapeData.stroke = { lineStrokeType: ShapeLineTypeEnum.NoLine };
    if (text) {
      shape.name = text;
      shape.shapeData.shapeText = applyShapeTextStyle(applyTextToShapeText(shape.shapeData.shapeText, text),
        { fs: size, ff: "Arial", cl: { rgb: color }, bl: bold ? BooleanNumber.TRUE : BooleanNumber.FALSE });
    }
    return add(shape);
  }

  function label(text: string, left: number, top: number, width: number, size: number, color = ink, bold = false, face = "Arial") {
    context.font = `${bold ? "bold " : ""}${size}pt "${face}"`;
    size = Math.min(size, Math.floor(size * (width - 8) / context.measureText(text).width));
    const shape = createBoardTextBoxShapeElement({
      left, top, width, height: Math.ceil(size * 1.65) + 6, text,
      horizontalAlign: HorizontalAlign.LEFT, verticalAlign: VerticalAlign.MIDDLE,
      textStyle: { fs: size, ff: face, cl: { rgb: color }, bl: bold ? BooleanNumber.TRUE : BooleanNumber.FALSE },
    });
    shape.name = text;
    shape.shapeData.fill = { fillType: ShapeFillEnum.NoFill };
    return add(shape);
  }

  function note(text: string, x: number, y: number, fill: string, width = 130, height = 104, size = 13) {
    return box(x, y, width, height, fill, text, size, ink, "sticky", false);
  }

  function line(start: IBoardConnectorEndpoint, end: IBoardConnectorEndpoint, color: string, thickness: number, arrow = false) {
    return add(createBoardConnectorElement({
      start, end, routing: "straight",
      style: { stroke: color, strokeWidth: thickness, endMarker: { type: arrow ? "filledArrow" : "none" } },
    }));
  }

  function connect(from: string, to: string, color = ink, a: Side = "right", b: Side = "left", arrow = true, thickness = 3) {
    return line({ kind: "shapeSite", shapeId: from, connectionSiteId: BoardConnectorSiteBySide[a] },
      { kind: "shapeSite", shapeId: to, connectionSiteId: BoardConnectorSiteBySide[b] }, color, thickness, arrow);
  }

  function rule(x: number, y: number, x2: number, y2: number, color: string, thickness = 2) {
    return line({ kind: "free", x, y }, { kind: "free", x: x2, y: y2 }, color, thickness);
  }

  async function photo(key: Photograph, left: number, top: number, width: number, height: number) {
    return add(createBoardImageElement({
      left, top, width, height, source: await printedPhoto(key, width, height), imageSourceType: ImageSourceType.BASE64,
    }));
  }

  return { box, label, note, connect, rule, photo, group };
}
