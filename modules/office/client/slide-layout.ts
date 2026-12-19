import { BooleanNumber, generateRandomId, HorizontalAlign, ImageSourceType, VerticalAlign } from "@univerjs/core";
import { applyShapeTextAlignment, applyShapeTextStyle, applyTextToShapeText, ShapeFillEnum, ShapeLineTypeEnum, ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import {
  createSlideByLayout, PageElementTypeEnum, SlideBackgroundTypeEnum, SlidePageLayoutTypeEnum, type ISlidePageElement,
} from "@univerjs-pro/slides";
import { printedPhoto, type Photograph } from "./starter-photos";

interface Lettering {
  color?: string;
  face?: string;
  bold?: boolean;
  italic?: boolean;
  align?: HorizontalAlign;
}

export type SlideLayout = ReturnType<typeof slideLayout>;

/** The built-in widescreen layout is 960 by 540. Each component becomes an editable page element. */
export function slideLayout(name: string, background: string, notes: string) {
  const page = createSlideByLayout({ layoutType: SlidePageLayoutTypeEnum.Blank, name });
  page.background = { type: SlideBackgroundTypeEnum.Solid, color: background };
  page.speakerNotes = notes;
  const context = document.createElement("canvas").getContext("2d")!;
  const noLine = { lineStrokeType: ShapeLineTypeEnum.NoLine };

  function place(element: ISlidePageElement) {
    page.elements[element.id] = { ...element, visible: true, selectable: true };
    page.elementOrder.push(element.id);
  }

  function shape(left: number, top: number, width: number, height: number, color: string, type = ShapeTypeEnum.Rect) {
    place({
      type: PageElementTypeEnum.Shape, id: generateRandomId(10), transform: { left, top, width, height },
      shapeData: { shapeType: type, stroke: noLine, fill: { fillType: ShapeFillEnum.SolidFill, color } },
    });
  }

  function dot(x: number, y: number, diameter: number, color: string) {
    shape(x, y, diameter, diameter, color, ShapeTypeEnum.Ellipse);
  }

  function text(content: string, left: number, top: number, width: number, size: number, style: Lettering = {}) {
    const color = style.color ?? "#1f2329";
    const id = generateRandomId(10);
    // Scale a long label as one line. The SDK measures font sizes in points and slide coordinates in CSS pixels.
    context.font = `${style.italic ? "italic" : "normal"} ${style.bold ? "bold" : "normal"} ${size}pt "${style.face ?? "Arial"}"`;
    const measured = context.measureText(content).width;
    size = Math.min(size, Math.floor(size * (width - 14) / measured));
    const font = {
      fs: size, ff: style.face ?? "Arial", cl: { rgb: color }, bl: style.bold ? BooleanNumber.TRUE : BooleanNumber.FALSE,
      it: style.italic ? BooleanNumber.TRUE : BooleanNumber.FALSE,
    };
    const shapeText = applyShapeTextStyle(applyTextToShapeText(undefined, content), font);
    const doc = shapeText.dataModel?.doc;
    if (doc?.body) {
      doc.id = id;
      doc.body.textRuns = [{ st: 0, ed: content.length, ts: font }];
    }
    const height = Math.ceil(size * 1.62) + 5;
    place({
      id, name: content, type: PageElementTypeEnum.Shape, transform: { left, top, width, height },
      shapeData: applyShapeTextAlignment({
        shapeType: ShapeTypeEnum.Rect, fill: { fillType: ShapeFillEnum.NoFill }, stroke: noLine, shapeText,
      }, { horizontalAlign: style.align ?? HorizontalAlign.LEFT, verticalAlign: VerticalAlign.MIDDLE }),
    });
  }

  async function photo(key: Photograph, left: number, top: number, width: number, height: number, mask?: ShapeTypeEnum) {
    place({
      id: generateRandomId(10), type: PageElementTypeEnum.Image, name: key, transform: { left, top, width, height },
      imageSourceType: ImageSourceType.BASE64, source: await printedPhoto(key, width, height), prstGeom: mask,
    });
  }

  return { page, shape, dot, text, photo };
}
