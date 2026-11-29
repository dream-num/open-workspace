import { PageElementTypeEnum, type ISlidePageElement } from "@univerjs-pro/slides";

/** A document's text as plain lines: the body is one string in which every paragraph ends with a return. */
const lines = (dataStream: string | undefined) => (dataStream ?? "").replace(/\r\n$/, "").replace(/\n$/, "")
  .split(/\r|\n/).map((line) => line.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trimEnd());
const plain = (dataStream: string | undefined) => lines(dataStream).join("\n").trim();

/** The text an element shows, whichever kind of element holds it. */
export function slideElementText(element: ISlidePageElement): string | undefined {
  switch (element.type) {
    case PageElementTypeEnum.Placeholder:
      return plain(element.placeholder.textConfig?.textDataByLevel?.slide?.body?.dataStream ?? element.placeholder.textConfig?.textData?.body?.dataStream ?? element.text) || undefined;
    case PageElementTypeEnum.Text:
      return plain(element.textData?.body?.dataStream ?? element.text) || undefined;
    case PageElementTypeEnum.Shape:
    case PageElementTypeEnum.Connector: {
      const text = (element as { shapeData?: { shapeText?: { text?: string; dataModel?: { doc?: { body?: { dataStream?: string } } } } } }).shapeData?.shapeText;
      return plain(text?.dataModel?.doc?.body?.dataStream ?? text?.text) || undefined;
    }
    default: return undefined;
  }
}
