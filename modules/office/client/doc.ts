import {
  BooleanNumber, DataStreamTreeTokenType, DocumentFlavor, DrawingTypeEnum, getDocsEmptySnapshot, IPermissionService, IUniverInstanceService, mergeLocales, NamedStyleType, type DocumentDataModel, type IDocumentData,
} from "@univerjs/core";
import { DocSelectionManagerService, DocStateChangeManagerService, setDocumentPermissionValue } from "@univerjs/docs";
import { UnitAction } from "@univerjs/protocol";
import { getStyleInTextRange, SetDocZoomRatioCommand } from "@univerjs/docs-ui";
import { ExchangeDocType } from "@univerjs-pro/exchange-client";
import { createUniver } from "@univerjs/presets";
import { dressComments } from "./comment-look";
import { localTemplate } from "./templates";
import { commandBridge, packLanguage, univerLocale, watermarkControl } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { editorLocale, markContentLanguage } from "./locale";
import { docLocales, docPlugins, docPresets } from "./doc.plugins";
import { resolveLicense } from "./license";
import { editorTheme, syncEditorTheme } from "./theme";
import { documentSurface } from "./doc-surface";
import { extractDocParagraphFromStream, type ExtractedDocParagraph } from "./evidence-anchor";
import type { EditorSession, MountEditor } from "./session";
import { findHeadingOffset } from "./link-target";
import { IDrawingManagerService } from "@univerjs/drawing";
import { focusMentionShape, shapeTexts } from "./mention-shapes";
import { phoneFor, pluginsForPhone, presetsForPhone } from "./phone";
import { rebindSnapshotUnitId } from "./snapshot-unit";

export { menus, toolbar } from "./doc.menus";
/** Documents have the switch between editing, suggesting and viewing at the end of the toolbar. */
export const modes = true;

type Document = ReturnType<ReturnType<typeof createUniver>["univerAPI"]["createDocument"]>;

export interface DocSession extends EditorSession {
  document: Document;
  /** Whether the document flows without page boundaries. Page features such as footnotes and breaks need pages. */
  pageless: () => boolean;
  /** Reads the selected span or enclosing non-empty paragraph for "Use as evidence" (BP91). */
  activeParagraph: () => (ExtractedDocParagraph & { segmentId?: string }) | undefined;
}

/**
 * Docs and Smart Docs share this editor. Docs are paged, like Google Docs and Word; Smart Docs use the SDK's
 * modern format, one flowing page of blocks. A document keeps the format it was created in.
 */
/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const createMount = (flavor: DocumentFlavor.TRADITIONAL | DocumentFlavor.MODERN): MountEditor<DocSession> => async (container, file, data, options) => {
  const { locale, formFactor } = options;
  const placed = editorLocale(locale);
  const resolvedLicense = resolveLicense(Boolean(options.collaboration));
  // The content's language is the document's own, set on it, not the reader's (GLB-035).
  if (options.collaboration && !options.presentation) markContentLanguage(container, file.id);
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const kind = flavor === DocumentFlavor.MODERN ? "smartdoc" : "doc";
  const joined = together && await together.collaborationPlugins(kind, container, true, file.protected, file.id, options.view, options.presentation, file.capabilities);
  const type = univerLocale(locale);
  const packs = await docLocales[packLanguage(locale)]();
  const phone = await phoneFor(formFactor, () => import("./phone.doc"));
  const [resolvedLocale, editorLicense] = await Promise.all([placed, resolvedLicense]);
  const { univer, univerAPI } = createUniver({
    ...editorTheme(),
    locale: type,
    ...resolvedLocale,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
    presets: phone ? presetsForPhone(phone, docPresets(container, Boolean(together), editorLicense)) : docPresets(container, Boolean(together), editorLicense),
    // The collaboration client's plugins are swapped too: version history has a mobile part in Sheets and none in Docs.
    plugins: phone ? pluginsForPhone(phone, [...docPlugins, ...joined?.plugins ?? []]) : [...docPlugins, ...joined?.plugins ?? []],
    ...(together ? { collaboration: true as const } : {}),
  });

  const stopTheme = syncEditorTheme(univerAPI, { darkMode: options.presentation?.darkMode });
  const isCommentEditor = dressComments(univer, univerAPI, container, locale);

  try {
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) await together.prepare(univer, univerAPI, kind, options, file, container);
    const loaded = together && await together.loadUnit(univer, kind, file.id, !options.view) ? univerAPI.getDocument(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this document.");
    const initial = data ? rebindSnapshotUnitId(data as IDocumentData, file.id) : getDocsEmptySnapshot(file.id, type, file.name, flavor);
    const document = loaded || univerAPI.createDocument({
      ...initial,
      id: file.id, title: file.name,
    });
    const model = univer.__getInjector().get(IUniverInstanceService).getUnit<DocumentDataModel>(file.id);
    // A template fills a new file once. A collaborated one starts with it on the server (Editor.tsx).
    if (!together && !data) {
      const [title, ...lines] = localTemplate(file.templateId, locale)?.lines ?? [];
      if (title) {
        document.insertText(0, title);
        document.findParagraphByText(title)?.setStyle({ namedStyleType: NamedStyleType.TITLE, textStyle: { fs: 28 } });
        for (const line of lines) document.appendParagraph(line);
      }
    }

    const pageless = () => model?.getDocumentStyle().documentFlavor !== DocumentFlavor.TRADITIONAL;
    const injector = univer.__getInjector();
    const selections = injector.get(DocSelectionManagerService);
    const permissionService = injector.get(IPermissionService);
    if (options.readOnly) setDocumentPermissionValue(permissionService, file.id, file.id, UnitAction.Edit, false);
    return {
      api: univerAPI, document, commands: commandBridge(univer),
      readOnly: (locked) => setDocumentPermissionValue(permissionService, file.id, file.id, UnitAction.Edit, !locked),
      ...(together ? { collaboration: together.collaborationState(univer, univerAPI, file.id, joined!.openHistory) } : {}),
      // A standalone snapshot's catalog timestamp can move while the editor still holds the old text.
      focusPassage({ anchor, text }) {
        if (anchor.kind !== "paragraph") return false;
        const snapshot = document.save();
        const body = anchor.segmentId ? (snapshot.headers?.[anchor.segmentId] ?? snapshot.footers?.[anchor.segmentId])?.body : snapshot.body;
        if (file.id.startsWith("preview:") && body?.dataStream[anchor.start] === DataStreamTreeTokenType.CUSTOM_BLOCK) {
          const block = body.customBlocks?.find(item => item.startIndex === anchor.start);
          if (block && snapshot.drawings?.[block.blockId]?.drawingType === DrawingTypeEnum.DRAWING_IMAGE) {
            document.setSelection(anchor.start, anchor.start + 1);
            return true;
          }
        }
        const line = body?.dataStream.slice(anchor.start).split(/[\r\n]/u, 1)[0];
        if (!line || line.replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ").trim() !== text) return false;
        const end = anchor.start + line.length;
        if (anchor.segmentId) selections.replaceDocRanges([{ startOffset: anchor.start, endOffset: end, segmentId: anchor.segmentId }], { unitId: file.id, subUnitId: file.id });
        else document.setSelection(anchor.start, end);
        return true;
      },
      focusMentionShape(elementId) {
        return Boolean(document.getShape(elementId)) && focusMentionShape(injector.get(IDrawingManagerService), file.id, elementId);
      },
      focusSelectionAnchor(anchor) {
        const match = /^doc:(?:([^:]+):)?(\d+)-(\d+)$/.exec(anchor.trim());
        if (!match) return false;
        const segmentId = match[1];
        const rawStart = Number(match[2]);
        const rawEnd = Number(match[3]);
        if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) return false;
        const snapshot = document.save();
        const body = segmentId ? (snapshot.headers?.[segmentId] ?? snapshot.footers?.[segmentId])?.body : snapshot.body;
        const stream = body?.dataStream ?? "";
        if (!stream.length) return false;
        const trailing = stream.endsWith("\r\n") ? 2 : stream.endsWith("\n") ? 1 : 0;
        const maxOffset = Math.max(0, stream.length - trailing);
        const start = Math.max(0, Math.min(rawStart, maxOffset));
        const end = Math.max(0, Math.min(rawEnd, maxOffset));
        if (end <= start) return false;
        try {
          if (segmentId) selections.replaceDocRanges([{ startOffset: start, endOffset: end, segmentId }], { unitId: file.id, subUnitId: file.id });
          else document.setSelection(start, end);
          return true;
        } catch {
          return false;
        }
      },
      focusLinkTarget(target) {
        if (!target.heading) return false;
        const range = findHeadingOffset(
          document.save().body,
          target.heading,
          (style) => style === NamedStyleType.TITLE || style === NamedStyleType.SUBTITLE
            || (style !== undefined && style >= NamedStyleType.HEADING_1 && style <= NamedStyleType.HEADING_5),
        );
        if (!range) return false;
        try {
          document.setSelection(range.start, range.end);
          return true;
        } catch {
          return false;
        }
      },
      surface: saved => {
        const range = selections.getActiveTextRange();
        const before = range && !range.segmentId && range.startOffset === range.endOffset
          ? model?.getBody()?.paragraphs?.find(p => p.startIndex >= range.startOffset)?.paragraphId : undefined;
        return documentSurface(kind, file.id, range, saved && together ? model?.getRev() : undefined, before, Boolean(together));
      },
      // The Facade has no reader for the cursor, so this asks the selection service and reads the runs it covers.
      selectionFormat() {
        const range = selections.getActiveTextRange();
        const body = model?.getBody();
        if (!range || !body) return {};
        const text = getStyleInTextRange(body, range, { ff: "Arial", fs: 11, ...model?.getDocumentStyle().textStyle });
        const paragraph = body.paragraphs?.find((entry) => entry.startIndex >= range.startOffset)?.paragraphStyle;
        return {
          bold: text.bl === BooleanNumber.TRUE, italic: text.it === BooleanNumber.TRUE, underline: text.ul?.s === BooleanNumber.TRUE,
          strikethrough: text.st?.s === BooleanNumber.TRUE, font: text.ff ?? undefined, size: text.fs ?? undefined,
          paragraphStyle: paragraph?.namedStyleType ?? NamedStyleType.NORMAL_TEXT,
        };
      },
      save: () => document.save(), dispose: () => { stopTheme(); univer.dispose(); },
      // @ in the body, a header, a footer or a shape, on a document shared through the workspace server (MN2).
      ...(together && !options.view && !options.presentation ? { mentionHost: { kind: "doc" as const, isCommentEditor, injector, shapes: () => shapeTexts(univerAPI, document.getShapes()) } } : {}),
      // Typing reaches the document's changes a moment after it is shown; what was typed last goes before a save.
      prepareSave: () => univer.__getInjector().get(DocStateChangeManagerService).flushPendingChanges(file.id),
      exchange: {
        imports: ["docx", "doc"],
        // A Word file becomes a document of this product's format.
        importFile: (source) => univerAPI.importDocToSnapshotAsync(source, {
          docType: flavor === DocumentFlavor.MODERN ? ExchangeDocType.MODERN : ExchangeDocType.TRADITIONAL,
        }),
        exports: { docx: () => univerAPI.exportDocBySnapshotAsync(document.save()) },
      },
      // The marks around tables and blocks are control characters; a file list shows the words only.
      preview: () => document.getBody().dataStream.slice(0, 500).replace(/\r/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").split("\n")
        .map((line) => line.trim()).filter(Boolean).slice(0, 6).join("\n"),
      zoom: (ratio) => univerAPI.executeCommand(SetDocZoomRatioCommand.id, { documentId: file.id, zoomRatio: ratio }),
      watermark: watermarkControl(univerAPI),
      pageless,
      activeParagraph: () => {
        const range = selections.getActiveTextRange();
        const snapshot = document.save();
        const segmentId = range?.segmentId?.trim() || undefined;
        const body = segmentId
          ? (snapshot.headers?.[segmentId] ?? snapshot.footers?.[segmentId])?.body
          : snapshot.body;
        const stream = body?.dataStream ?? "";
        const extracted = extractDocParagraphFromStream(
          stream,
          range?.startOffset ?? 0,
          range?.endOffset ?? range?.startOffset ?? 0,
        );
        if (!extracted) return undefined;
        return segmentId ? { ...extracted, segmentId } : extracted;
      },
      // A stored document may be in the other format, from the time one product offered both.
      belongsTo: pageless() === (flavor === DocumentFlavor.MODERN) ? undefined : pageless() ? "smartdoc" : "doc",
    };
  } catch (error) {
    stopTheme();
    univer.dispose();
    throw error;
  }
};

export const mount = createMount(DocumentFlavor.TRADITIONAL);
