import { Fragment, createElement } from "react";
import {
  BaselineOffset, BooleanNumber, BuildTextUtils, DataStreamTreeTokenType, DEFAULT_DOCUMENT_PARAGRAPH_LINE_SPACING,
  DEFAULT_DOCUMENT_PARAGRAPH_SPACE_ABOVE, DEFAULT_DOCUMENT_PARAGRAPH_SPACE_BELOW, DocumentFlavor, DrawingTypeEnum,
  getDocsEmptySnapshot, HorizontalAlign, IPermissionService, IUniverInstanceService, mergeLocales, NamedStyleType,
  resolveDocumentParagraphBullet, SpacingRule,
  type DocumentDataModel, type IDocumentData, type Injector,
} from "@univerjs/core";
import { DocSelectionManagerService, DocSkeletonManagerService, DocStateChangeManagerService, setDocumentPermissionValue } from "@univerjs/docs";
import { UnitAction } from "@univerjs/protocol";
import {
  ChangeListNestingLevelCommand, getStyleInTextRange, SetDocZoomRatioCommand, SetInlineFormatFontSizeCommand,
} from "@univerjs/docs-ui";
import { DocumentEditArea, IRenderManagerService } from "@univerjs/engine-render";
import { ExchangeDocType } from "@univerjs-pro/exchange-client";
import { createUniver } from "@univerjs/presets";
import { dressComments } from "./comment-look";
import { localTemplate } from "./templates";
import { commandBridge, packLanguage, univerLocale } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { editorLocale, markContentLanguage } from "./locale";
import { docLocales, docPlugins, docPresets } from "./doc.plugins";
import { resolveLicense } from "./license";
import { editorTheme, syncEditorTheme } from "./theme";
import { registerDocListCommands } from "./doc-list";
import { pickFormatParagraph } from "./doc-list-plan";
import { documentSurface } from "./doc-surface";
import { extractDocParagraphFromStream, type ExtractedDocParagraph } from "./evidence-anchor";
import type { EditorSession, MountEditor } from "./session";
import { findHeadingOffset } from "./link-target";
import { IDrawingManagerService } from "@univerjs/drawing";
import { focusMentionShape, shapeTexts } from "./mention-shapes";
import { phoneFor, pluginsForPhone, presetsForPhone } from "./phone";
import { rebindSnapshotUnitId } from "./snapshot-unit";
import { countText, type TextCounts } from "./word-count";
import { DocWordCountOverlay, type WordCountControls } from "./WordCountDialog";
import { createDocProofreadRenderer } from "./doc-proofread-overlay";
import { DocProofreadPanel, type ProofreadControls } from "./ProofreadPanel";

export { menus, toolbar } from "./doc.menus";
/** Documents have the switch between editing, suggesting and viewing at the end of the toolbar. */
export const modes = true;

type Document = ReturnType<ReturnType<typeof createUniver>["univerAPI"]["createDocument"]>;

export interface DocSession extends EditorSession {
  document: Document;
  injector: Injector;
  /** Whether the document flows without page boundaries. Page features such as footnotes and breaks need pages. */
  pageless: () => boolean;
  /** Whether the active cursor or selection is inside a table. */
  inTable: () => boolean;
  /** Opens the header or footer edit area (defaulting to footer when in the body) and inserts a live PAGE number field. */
  insertPageNumber: (editArea?: DocumentEditArea.HEADER | DocumentEditArea.FOOTER) => Promise<boolean>;
  /** Word count modal and live typing pill controls. */
  wordCount: WordCountControls;
  /** Non-modal right-side Spelling and grammar review panel with live canvas wavy underlines. */
  proofread: ProofreadControls;
  /** Reads the selected span or enclosing non-empty paragraph for "Use as evidence" (BP91). */
  activeParagraph: () => (ExtractedDocParagraph & { segmentId?: string }) | undefined;
  /** Increases (+1) or decreases (-1) list nesting level for list items, or paragraph left indent for plain paragraphs. */
  indent: (delta: 1 | -1) => Promise<boolean>;
  /** Applies an automatic line spacing multiplier (e.g. 1, 1.15, 1.5, 2) to the selected paragraph(s). */
  setLineSpacing: (multiplier: number) => Promise<boolean>;
  /** Toggles space before or after the selected paragraph(s) between 10pt and 0pt, matching Google Docs. */
  toggleParagraphSpace: (edge: "above" | "below") => Promise<boolean>;
  /** Steps the selected text's font size up or down by `delta` points, clamped to [1, 400]. */
  stepFontSize: (delta: number) => Promise<boolean>;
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
    const template = !together && !data ? localTemplate(file.templateId, locale) : undefined;
    if (template?.kind === kind && !template.lines) {
      await (await import("./doc-starters")).startDocument(initial, template.id, kind === "smartdoc");
    }
    const document = loaded || univerAPI.createDocument({
      ...initial,
      id: file.id, title: file.name,
    });
    const model = univer.__getInjector().get(IUniverInstanceService).getUnit<DocumentDataModel>(file.id);
    // A template fills a new file once. A collaborated one starts with it on the server (Editor.tsx).
    if (!together && !data) {
      const [title, ...lines] = template?.lines ?? [];
      if (title) {
        document.insertText(0, title);
        document.findParagraphByText(title)?.setStyle({ namedStyleType: NamedStyleType.TITLE, textStyle: { fs: 28 } });
        for (const line of lines) document.appendParagraph(line);
      }
    }

    const pageless = () => model?.getDocumentStyle().documentFlavor !== DocumentFlavor.TRADITIONAL;
    const injector = univer.__getInjector();
    registerDocListCommands(injector);
    const selections = injector.get(DocSelectionManagerService);
    const renderManager = injector.get(IRenderManagerService);
    const permissionService = injector.get(IPermissionService);
    const bridge = commandBridge(univer);
    if (options.readOnly) setDocumentPermissionValue(permissionService, file.id, file.id, UnitAction.Edit, false);

    const selectedParagraphs = () => {
      const range = selections.getActiveTextRange();
      const ranges = selections.getDocRanges() ?? [];
      const activeRanges = ranges.length > 0 ? ranges : range ? [range] : [];
      if (!model || activeRanges.length === 0) return undefined;
      const segmentId = activeRanges[0].segmentId;
      const body = model.getSelfOrHeaderFooterModel(segmentId)?.getBody();
      if (!body) return undefined;
      const paragraphs = BuildTextUtils.range.getParagraphsInRanges(activeRanges, body.paragraphs ?? [], body.dataStream ?? "");
      return {
        range: range ?? activeRanges[0],
        segmentId,
        body,
        paragraphs,
        representative: pickFormatParagraph(paragraphs, body.dataStream ?? ""),
      };
    };

    const readSelectionFormat = () => {
      const active = selectedParagraphs();
      if (!active || !model) return {};
      const { range, body, representative } = active;
      const text = getStyleInTextRange(body, range, { ff: "Arial", fs: 11, ...model.getDocumentStyle().textStyle });
      const paragraphStyle = representative?.paragraphStyle;
      const snapshot = model.getSnapshot();
      const bullet = representative ? resolveDocumentParagraphBullet(snapshot, representative) : undefined;
      const align = paragraphStyle?.horizontalAlign === HorizontalAlign.CENTER ? "center" as const
        : paragraphStyle?.horizontalAlign === HorizontalAlign.RIGHT ? "right" as const
        : paragraphStyle?.horizontalAlign === HorizontalAlign.JUSTIFIED ? "justify" as const
        : "left" as const;
      const lineSpacing = paragraphStyle?.spacingRule === SpacingRule.EXACT
        ? undefined
        : paragraphStyle?.lineSpacing ?? DEFAULT_DOCUMENT_PARAGRAPH_LINE_SPACING;
      return {
        bold: text.bl === BooleanNumber.TRUE,
        italic: text.it === BooleanNumber.TRUE,
        underline: text.ul?.s === BooleanNumber.TRUE,
        strikethrough: text.st?.s === BooleanNumber.TRUE,
        superscript: text.va === BaselineOffset.SUPERSCRIPT,
        subscript: text.va === BaselineOffset.SUBSCRIPT,
        font: text.ff ?? undefined,
        size: text.fs ?? undefined,
        textColor: text.cl?.rgb ?? undefined,
        highlightColor: text.bg?.rgb ?? undefined,
        paragraphStyle: paragraphStyle?.namedStyleType ?? NamedStyleType.NORMAL_TEXT,
        align,
        listType: bullet?.listType,
        lineSpacing,
        spaceAbove: paragraphStyle?.spaceAbove?.v ?? DEFAULT_DOCUMENT_PARAGRAPH_SPACE_ABOVE,
        spaceBelow: paragraphStyle?.spaceBelow?.v ?? DEFAULT_DOCUMENT_PARAGRAPH_SPACE_BELOW,
      };
    };

    let liveWordCount = false;
    const liveWordCountListeners = new Set<() => void>();
    let proofreadOpen = false;
    const proofreadListeners = new Set<() => void>();
    const proofreadRenderer = createDocProofreadRenderer(file.id, injector);
    const proofread: ProofreadControls = {
      isOpen: () => proofreadOpen,
      open() {
        if (proofreadOpen) return;
        proofreadOpen = true;
        for (const listener of proofreadListeners) listener();
      },
      close() {
        if (!proofreadOpen) return;
        proofreadOpen = false;
        proofreadRenderer.clear();
        for (const listener of proofreadListeners) listener();
      },
      subscribe(listener: () => void) {
        proofreadListeners.add(listener);
        return () => { proofreadListeners.delete(listener); };
      },
      renderer: proofreadRenderer,
    };
    const wordCount: WordCountControls = {
      readStats() {
        const body = document.getBody();
        const total = countText(body.dataStream ?? "");
        let pages: number | undefined;
        if (!pageless()) {
          const skeleton = renderManager.getRenderUnitById(file.id)?.with(DocSkeletonManagerService).getSkeleton();
          pages = Math.max(1, skeleton?.getSkeletonData()?.pages?.length ?? 1);
        }
        const range = selections.getActiveTextRange();
        let selected: TextCounts | undefined;
        if (range && range.endOffset > range.startOffset) {
          const segmentBody = model?.getSelfOrHeaderFooterModel(range.segmentId)?.getBody();
          const slice = segmentBody?.dataStream?.slice(range.startOffset, range.endOffset) ?? "";
          if (slice) selected = countText(slice);
        }
        return { ...total, ...(pages !== undefined ? { pages } : {}), ...(selected ? { selected } : {}) };
      },
      getLive: () => liveWordCount,
      setLive(show: boolean) {
        if (liveWordCount === show) return;
        liveWordCount = show;
        for (const listener of liveWordCountListeners) listener();
      },
      subscribe(listener: () => void) {
        liveWordCountListeners.add(listener);
        return () => { liveWordCountListeners.delete(listener); };
      },
    };
    const inTable = () => {
      const rectRanges = selections.getRectRanges();
      if (rectRanges && rectRanges.length > 0) return true;
      const range = selections.getActiveTextRange();
      if (!range) return false;
      const body = model?.getSelfOrHeaderFooterModel(range.segmentId)?.getBody();
      if (!body?.tables?.length) return false;
      return body.tables.some((table) => range.startOffset >= table.startIndex && range.endOffset <= table.endIndex);
    };
    const insertPageNumber = async (editArea?: DocumentEditArea.HEADER | DocumentEditArea.FOOTER) => {
      if (!model || pageless()) return false;
      if (editArea !== undefined) {
        const opened = await bridge.execute("doc.command.open-header-footer-panel", { editArea });
        if (!opened) return false;
      } else {
        const snapshot = model.getSnapshot();
        const activeSegment = selections.getActiveTextRange()?.segmentId;
        const inHeaderOrFooter = Boolean(activeSegment && (snapshot.headers?.[activeSegment] || snapshot.footers?.[activeSegment]));
        if (!inHeaderOrFooter) {
          const opened = await bridge.execute("doc.command.open-header-footer-panel", { editArea: DocumentEditArea.FOOTER });
          if (!opened) return false;
        }
      }
      return bridge.execute("doc.command.insert-header-footer-field", { unitId: file.id, fieldType: "PAGE" });
    };

    return {
      api: univerAPI, document, injector, commands: bridge,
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
      selectionFormat: readSelectionFormat,
      async indent(delta) {
        const active = selectedParagraphs();
        if (!active || !model) return false;
        const snapshot = model.getSnapshot();
        const hasList = active.paragraphs.some((paragraph) => Boolean(resolveDocumentParagraphBullet(snapshot, paragraph)));
        if (hasList) return bridge.execute(ChangeListNestingLevelCommand.id, { type: delta });
        const current = active.representative?.paragraphStyle?.indentStart?.v ?? 0;
        const next = Math.max(0, Math.round(current + delta * 36));
        return bridge.execute("doc-paragraph-setting.command", { paragraph: { indentStart: { v: next } } });
      },
      setLineSpacing: (multiplier) => bridge.execute("doc-paragraph-setting.command", {
        paragraph: { lineSpacing: multiplier, spacingRule: SpacingRule.AUTO },
      }),
      toggleParagraphSpace(edge) {
        const format = readSelectionFormat();
        if (edge === "above") {
          const next = (format.spaceAbove ?? 0) > 0 ? 0 : 10;
          return bridge.execute("doc-paragraph-setting.command", { paragraph: { spaceAbove: { v: next } } });
        }
        const next = (format.spaceBelow ?? 0) > 0 ? 0 : 10;
        return bridge.execute("doc-paragraph-setting.command", { paragraph: { spaceBelow: { v: next } } });
      },
      stepFontSize(delta) {
        const current = readSelectionFormat().size ?? 11;
        const next = Math.max(1, Math.min(400, Math.round(current + delta)));
        return bridge.execute(SetInlineFormatFontSizeCommand.id, { value: next });
      },
      save: () => document.save(), dispose: () => { proofreadRenderer.dispose(); stopTheme(); univer.dispose(); },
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
      pageless,
      inTable,
      insertPageNumber,
      wordCount,
      proofread,
      overlay: ({ file: currentFile, flush, openDialog }) => createElement(
        Fragment,
        null,
        createElement(DocWordCountOverlay, { controls: wordCount, openDialog }),
        createElement(DocProofreadPanel, { file: currentFile, flush, controls: proofread }),
      ),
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
