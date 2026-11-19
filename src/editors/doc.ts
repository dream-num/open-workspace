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

export const mount: MountEditor<DocSession> = async (container, file, data, { locale }) => {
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
    // New documents start with pages, like Google Docs; the SDK's own default is the pageless format.
    const document = univerAPI.createDocument({
      ...(data as IDocumentData | undefined ?? getDocsEmptySnapshot(file.id, type, file.name, DocumentFlavor.TRADITIONAL)),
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

    return {
      api: univerAPI, document, commands: commandBridge(univer),
      save: () => document.save(), dispose: () => univer.dispose(),
      exchange: {
        imports: ["docx", "doc"],
        // A Word file has pages, so it is imported in the paged format rather than the SDK's pageless default.
        importFile: (source) => univerAPI.importDocToSnapshotAsync(source, { docType: ExchangeDocType.TRADITIONAL }),
        exports: { docx: () => univerAPI.exportDocBySnapshotAsync(document.save()) },
      },
      preview: () => document.getBody().dataStream.slice(0, 500).replace(/\r/g, "\n").split("\n")
        .map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n"),
      zoom: (ratio) => univerAPI.executeCommand(SetDocZoomRatioCommand.id, { documentId: file.id, zoomRatio: ratio }),
      watermark: watermarkControl(univerAPI),
      pageless: () => model?.getDocumentStyle().documentFlavor !== DocumentFlavor.TRADITIONAL,
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
