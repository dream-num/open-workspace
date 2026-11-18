import { NamedStyleType, type IDocumentData } from "@univerjs/core";
import { SetDocZoomRatioCommand, SetInlineFormatBoldCommand, SetInlineFormatFontFamilyCommand,
  SetInlineFormatFontSizeCommand, SetInlineFormatItalicCommand, SetInlineFormatTextColorCommand,
  SetInlineFormatUnderlineCommand, SetParagraphNamedStyleCommand } from "@univerjs/docs-ui";
import { UniverDocsCorePreset } from "@univerjs/preset-docs-core";
import enUS from "@univerjs/preset-docs-core/locales/en-US";
import { createUniver, LocaleType } from "@univerjs/presets";
import "@univerjs/preset-docs-core/lib/index.css";
import { templateById } from "../templates";
import type { MountEditor } from "./session";

const formatCommands = {
  bold: SetInlineFormatBoldCommand, italic: SetInlineFormatItalicCommand, underline: SetInlineFormatUnderlineCommand,
  font: SetInlineFormatFontFamilyCommand, size: SetInlineFormatFontSizeCommand, color: SetInlineFormatTextColorCommand,
};

export const mount: MountEditor = (container, file, data) => {
  const { univer, univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: enUS },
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
      api: univerAPI, save: () => document.save(), dispose: () => univer.dispose(),
      preview: () => document.getBody().dataStream.slice(0, 500).replace(/\r/g, "\n").split("\n")
        .map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n"),
      zoom: (ratio) => univerAPI.executeCommand(SetDocZoomRatioCommand.id, { documentId: file.id, zoomRatio: ratio }),
      format: (key, value) => univerAPI.executeCommand(formatCommands[key].id, { value: key === "size" ? Number(value) : value }),
      paragraph: (style) => univerAPI.executeCommand(SetParagraphNamedStyleCommand.id, { value: Number(style) }),
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
