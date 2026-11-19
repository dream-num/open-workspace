import { NamedStyleType, type IDocumentData } from "@univerjs/core";
import { SetDocZoomRatioCommand } from "@univerjs/docs-ui";
import { UniverDocsCorePreset } from "@univerjs/preset-docs-core";
import { createUniver } from "@univerjs/presets";
import "@univerjs/preset-docs-core/lib/index.css";
import { templateById } from "../templates";
import { commandBridge, univerLocale } from "./commands";
import { googleTheme } from "./theme";
import type { EditorSession, MountEditor } from "./session";

export { menus, toolbar } from "./doc.menus";

const localePacks = {
  "en-US": () => import("@univerjs/preset-docs-core/locales/en-US"),
  "zh-CN": () => import("@univerjs/preset-docs-core/locales/zh-CN"),
};

export type DocSession = EditorSession;

export const mount: MountEditor<DocSession> = async (container, file, data, { locale }) => {
  const type = univerLocale(locale);
  const { univer, univerAPI } = createUniver({
    theme: googleTheme,
    locale: type,
    locales: { [type]: (await localePacks[locale]()).default },
    presets: [UniverDocsCorePreset({ container, header: false, toolbar: false, footer: false })],
  });

  try {
    const document = univerAPI.createDocument({ ...data as IDocumentData | undefined, id: file.id, title: file.name });
    if (!data) {
      const [title, ...lines] = templateById(file.templateId)?.lines ?? [];
      if (title) {
        document.insertText(0, title);
        document.findParagraphByText(title)?.setStyle({ namedStyleType: NamedStyleType.TITLE, textStyle: { fs: 28 } });
        for (const line of lines) document.appendParagraph(line);
      }
    }

    return {
      api: univerAPI, commands: commandBridge(univer),
      save: () => document.save(), dispose: () => univer.dispose(),
      preview: () => document.getBody().dataStream.slice(0, 500).replace(/\r/g, "\n").split("\n")
        .map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n"),
      zoom: (ratio) => univerAPI.executeCommand(SetDocZoomRatioCommand.id, { documentId: file.id, zoomRatio: ratio }),
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
