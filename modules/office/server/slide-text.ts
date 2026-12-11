import type { IDocumentBody } from "@univerjs/core";
import { PageElementTypeEnum, type ISlidePageElement } from "@univerjs-pro/slides";
import { withCurrentNames } from "./mentions.ts";

/** A document's text as plain lines: the body is one string in which every paragraph ends with a return. */
const lines = (dataStream: string | undefined) => (dataStream ?? "").replace(/\r\n$/, "").replace(/\n$/, "")
  .split(/\r|\n/).map((line) => line.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trimEnd());
const plain = (dataStream: string | undefined) => lines(dataStream).join("\n").trim();

/** The text an element shows, whichever kind of element holds it, each mention in it with the name given for its person (MN2). */
export function slideElementText(element: ISlidePageElement, names: ReadonlyMap<string, string> = new Map()): string | undefined {
  const named = (body: IDocumentBody | undefined) => withCurrentNames(body, names)?.dataStream;
  switch (element.type) {
    case PageElementTypeEnum.Placeholder:
      return plain(named(element.placeholder.textConfig?.textDataByLevel?.slide?.body) ?? named(element.placeholder.textConfig?.textData?.body) ?? element.text) || undefined;
    case PageElementTypeEnum.Text:
      return plain(named(element.textData?.body) ?? element.text) || undefined;
    case PageElementTypeEnum.Shape:
    case PageElementTypeEnum.Connector: {
      const text = (element as { shapeData?: { shapeText?: { text?: string; dataModel?: { doc?: { body?: IDocumentBody } } } } }).shapeData?.shapeText;
      return plain(named(text?.dataModel?.doc?.body) ?? text?.text) || undefined;
    }
    default: return undefined;
  }
}
