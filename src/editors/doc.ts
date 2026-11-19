import {
  DocumentFlavor, getDocsEmptySnapshot, IUniverInstanceService, mergeLocales, NamedStyleType, type DocumentDataModel, type IDocumentData,
} from "@univerjs/core";
import { SetDocZoomRatioCommand } from "@univerjs/docs-ui";
import { ExchangeDocType } from "@univerjs-pro/exchange-client";
import { createUniver } from "@univerjs/presets";
import { templateById } from "../templates";
import { commandBridge, univerLocale, watermarkControl } from "./commands";
import { docLocales, docPlugins, docPresets } from "./doc.plugins";
import { googleTheme } from "./theme";
import type { EditorSession, MountEditor } from "./session";

export { menus, toolbar } from "./doc.menus";

type Document = ReturnType<ReturnType<typeof createUniver>["univerAPI"]["createDocument"]>;

export interface DocSession extends EditorSession {
  document: Document;
  /** Whether the document flows without page boundaries. Page features such as footnotes and breaks need pages. */
  pageless: () => boolean;
}

/**
 * Docs and Smart Docs share this editor. Docs are paged, like Google Docs and Word; Smart Docs use the SDK's
 * modern format, one flowing page of blocks. A document keeps the format it was created in.
 */
export const createMount = (flavor: DocumentFlavor.TRADITIONAL | DocumentFlavor.MODERN): MountEditor<DocSession> => async (container, file, data, { locale }) => {
  const type = univerLocale(locale);
  const packs = await docLocales[locale]();
  const { univer, univerAPI } = createUniver({
    theme: googleTheme,
    locale: type,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
    presets: docPresets(container),
    plugins: docPlugins,
  });

  try {
    const document = univerAPI.createDocument({
      ...(data as IDocumentData | undefined ?? getDocsEmptySnapshot(file.id, type, file.name, flavor)),
      id: file.id, title: file.name,
    });
    const model = univer.__getInjector().get(IUniverInstanceService).getUnit<DocumentDataModel>(file.id);
    if (!data) {
      const [title, ...lines] = templateById(file.templateId)?.lines ?? [];
      if (title) {
        document.insertText(0, title);
        document.findParagraphByText(title)?.setStyle({ namedStyleType: NamedStyleType.TITLE, textStyle: { fs: 28 } });
        for (const line of lines) document.appendParagraph(line);
      }
    }

    const pageless = () => model?.getDocumentStyle().documentFlavor !== DocumentFlavor.TRADITIONAL;
    return {
      api: univerAPI, document, commands: commandBridge(univer),
      save: () => document.save(), dispose: () => univer.dispose(),
      exchange: {
        imports: ["docx", "doc"],
        // A Word file becomes a document of this product's format.
        importFile: (source) => univerAPI.importDocToSnapshotAsync(source, {
          docType: flavor === DocumentFlavor.MODERN ? ExchangeDocType.MODERN : ExchangeDocType.TRADITIONAL,
        }),
        exports: { docx: () => univerAPI.exportDocBySnapshotAsync(document.save()) },
      },
      preview: () => document.getBody().dataStream.slice(0, 500).replace(/\r/g, "\n").split("\n")
        .map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n"),
      zoom: (ratio) => univerAPI.executeCommand(SetDocZoomRatioCommand.id, { documentId: file.id, zoomRatio: ratio }),
      watermark: watermarkControl(univerAPI),
      pageless,
      // A stored document may be in the other format, from the time one product offered both.
      belongsTo: pageless() === (flavor === DocumentFlavor.MODERN) ? undefined : pageless() ? "smartdoc" : "doc",
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};

export const mount = createMount(DocumentFlavor.TRADITIONAL);
