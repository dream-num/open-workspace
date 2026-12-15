import { ArrangeTypeEnum, CommandType, CustomCommandExecutionError, HorizontalAlign, IAuthzIoService, ICommandService, IImageIoService, IMentionIOService, IPermissionService, IUndoRedoService, mergeLocales, Univer, VerticalAlign } from "@univerjs/core";
import { UnitAction } from "@univerjs/protocol";
import { FUniver } from "@univerjs/core/facade";
import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import {
  AddSlidePageCommand, createSlideByLayout, RemoveSlidePageCommand, setSlidePermissionValue, SetSlideZoomRatioOperation,
  PageElementTypeEnum, PlaceholderTypeEnum, resolveSlideElementTextDocument, SlidePageLayoutTypeEnum, UniverSlidesPlugin, type ISlideData,
} from "@univerjs-pro/slides";
import type { FSlide } from "@univerjs-pro/slides/facade";
import { UniverSlidesChartPlugin } from "@univerjs-pro/slides-chart";
import { UniverSlidesChartUIPlugin } from "@univerjs-pro/slides-chart-ui";
import { UniverSlidesPrintPlugin } from "@univerjs-pro/slides-print";
import { UniverSlidesTablePlugin } from "@univerjs-pro/slides-table";
import { UniverSlidesTableUIPlugin } from "@univerjs-pro/slides-table-ui";
import { UniverSlidesThreadCommentUIPlugin } from "@univerjs-pro/slides-thread-comment-ui";
import { EndSlideTextEditingCommand, hasActiveSlideTextEditor, ISlideDrawingStateService, ISlidePlaybackService, UniverSlidesUIPlugin } from "@univerjs-pro/slides-ui";
import { UniverDocsPlugin } from "@univerjs/docs";
import { UniverDocsUIPlugin } from "@univerjs/docs-ui";
import { UniverDrawingPlugin } from "@univerjs/drawing";
import { UniverDrawingUIPlugin } from "@univerjs/drawing-ui";
import { UniverRenderEnginePlugin } from "@univerjs/engine-render";
import { UniverUIPlugin } from "@univerjs/ui";
import { UniverWatermarkPlugin } from "@univerjs/watermark";
import "@univerjs/design/lib/index.css";
import "@univerjs/ui/lib/index.css";
import "@univerjs/docs-ui/lib/index.css";
import "@univerjs/drawing-ui/lib/index.css";
import "@univerjs/thread-comment-ui/lib/index.css";
import "@univerjs-pro/chart-ui/lib/index.css";
import "@univerjs-pro/shape-editor-ui/lib/index.css";
import "@univerjs-pro/slides-ui/lib/index.css";
import "@univerjs-pro/slides-chart-ui/lib/index.css";
import "@univerjs-pro/slides-table-ui/lib/index.css";
import "@univerjs-pro/slides-thread-comment-ui/lib/index.css";
import "@univerjs-pro/slides-print/lib/index.css";
import "./slide.css";
import "@univerjs/ui/facade";
import "@univerjs/watermark/facade";
import "@univerjs-pro/engine-chart/facade";
import "@univerjs-pro/slides/facade";
import "@univerjs-pro/slides-chart/facade";
import "@univerjs-pro/slides-table/facade";
import "@univerjs-pro/slides-print/facade";
import { UniverSlidesExchangeClientPlugin } from "@univerjs-pro/slides-exchange-client";
import "@univerjs-pro/slides-exchange-client/facade";
import { dressComments } from "./comment-look";
import { localTemplate, templateStyles } from "./templates";
import { resolveLicense } from "./license";
import { registerExchangeClient } from "./pro";
import { commandBridge, packLanguage, univerLocale, watermarkControl } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { editorLocale, markContentLanguage } from "./locale";
import { editorTheme, syncEditorTheme } from "./theme";
import { capability, providerId } from "@open-workspace/client-core/surface";
import type { EditorSession, MountEditor } from "./session";
import { shapeTexts } from "./mention-shapes";
import { phoneFor, registerForPhone } from "./phone";
import { rebindSnapshotUnitId } from "./snapshot-unit";

export { actions, menus, toolbar } from "./slide.menus";

// Each plugin that renders UI text ships its own locale pack; only the active language is loaded.
const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs/drawing-ui/locale/en-US"), import("@univerjs/thread-comment-ui/locale/en-US"),
    import("@univerjs-pro/slides/locale/en-US"), import("@univerjs-pro/slides-ui/locale/en-US"),
    import("@univerjs-pro/chart-ui/locale/en-US"), import("@univerjs-pro/engine-chart/locale/en-US"),
    import("@univerjs-pro/shape-editor-ui/locale/en-US"), import("@univerjs-pro/slides-chart-ui/locale/en-US"),
    import("@univerjs-pro/slides-table-ui/locale/en-US"), import("@univerjs-pro/slides-thread-comment-ui/locale/en-US"),
    import("@univerjs-pro/slides-print/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs/drawing-ui/locale/zh-CN"), import("@univerjs/thread-comment-ui/locale/zh-CN"),
    import("@univerjs-pro/slides/locale/zh-CN"), import("@univerjs-pro/slides-ui/locale/zh-CN"),
    import("@univerjs-pro/chart-ui/locale/zh-CN"), import("@univerjs-pro/engine-chart/locale/zh-CN"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-CN"), import("@univerjs-pro/slides-chart-ui/locale/zh-CN"),
    import("@univerjs-pro/slides-table-ui/locale/zh-CN"), import("@univerjs-pro/slides-thread-comment-ui/locale/zh-CN"),
    import("@univerjs-pro/slides-print/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/design/locale/ja-JP"), import("@univerjs/ui/locale/ja-JP"), import("@univerjs/docs-ui/locale/ja-JP"),
    import("@univerjs/drawing-ui/locale/ja-JP"), import("@univerjs/thread-comment-ui/locale/ja-JP"),
    import("@univerjs-pro/slides/locale/ja-JP"), import("@univerjs-pro/slides-ui/locale/ja-JP"),
    import("@univerjs-pro/chart-ui/locale/ja-JP"), import("@univerjs-pro/engine-chart/locale/ja-JP"),
    import("@univerjs-pro/shape-editor-ui/locale/ja-JP"), import("@univerjs-pro/slides-chart-ui/locale/ja-JP"),
    import("@univerjs-pro/slides-table-ui/locale/ja-JP"), import("@univerjs-pro/slides-thread-comment-ui/locale/ja-JP"),
    import("@univerjs-pro/slides-print/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/design/locale/zh-TW"), import("@univerjs/ui/locale/zh-TW"), import("@univerjs/docs-ui/locale/zh-TW"),
    import("@univerjs/drawing-ui/locale/zh-TW"), import("@univerjs/thread-comment-ui/locale/zh-TW"),
    import("@univerjs-pro/slides/locale/zh-TW"), import("@univerjs-pro/slides-ui/locale/zh-TW"),
    import("@univerjs-pro/chart-ui/locale/zh-TW"), import("@univerjs-pro/engine-chart/locale/zh-TW"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-TW"), import("@univerjs-pro/slides-chart-ui/locale/zh-TW"),
    import("@univerjs-pro/slides-table-ui/locale/zh-TW"), import("@univerjs-pro/slides-thread-comment-ui/locale/zh-TW"),
    import("@univerjs-pro/slides-print/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/design/locale/ko-KR"), import("@univerjs/ui/locale/ko-KR"), import("@univerjs/docs-ui/locale/ko-KR"),
    import("@univerjs/drawing-ui/locale/ko-KR"), import("@univerjs/thread-comment-ui/locale/ko-KR"),
    import("@univerjs-pro/slides/locale/ko-KR"), import("@univerjs-pro/slides-ui/locale/ko-KR"),
    import("@univerjs-pro/chart-ui/locale/ko-KR"), import("@univerjs-pro/engine-chart/locale/ko-KR"),
    import("@univerjs-pro/shape-editor-ui/locale/ko-KR"), import("@univerjs-pro/slides-chart-ui/locale/ko-KR"),
    import("@univerjs-pro/slides-table-ui/locale/ko-KR"), import("@univerjs-pro/slides-thread-comment-ui/locale/ko-KR"),
    import("@univerjs-pro/slides-print/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/design/locale/fr-FR"), import("@univerjs/ui/locale/fr-FR"), import("@univerjs/docs-ui/locale/fr-FR"),
    import("@univerjs/drawing-ui/locale/fr-FR"), import("@univerjs/thread-comment-ui/locale/fr-FR"),
    import("@univerjs-pro/slides/locale/fr-FR"), import("@univerjs-pro/slides-ui/locale/fr-FR"),
    import("@univerjs-pro/chart-ui/locale/fr-FR"), import("@univerjs-pro/engine-chart/locale/fr-FR"),
    import("@univerjs-pro/shape-editor-ui/locale/fr-FR"), import("@univerjs-pro/slides-chart-ui/locale/fr-FR"),
    import("@univerjs-pro/slides-table-ui/locale/fr-FR"), import("@univerjs-pro/slides-thread-comment-ui/locale/fr-FR"),
    import("@univerjs-pro/slides-print/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/design/locale/es-ES"), import("@univerjs/ui/locale/es-ES"), import("@univerjs/docs-ui/locale/es-ES"),
    import("@univerjs/drawing-ui/locale/es-ES"), import("@univerjs/thread-comment-ui/locale/es-ES"),
    import("@univerjs-pro/slides/locale/es-ES"), import("@univerjs-pro/slides-ui/locale/es-ES"),
    import("@univerjs-pro/chart-ui/locale/es-ES"), import("@univerjs-pro/engine-chart/locale/es-ES"),
    import("@univerjs-pro/shape-editor-ui/locale/es-ES"), import("@univerjs-pro/slides-chart-ui/locale/es-ES"),
    import("@univerjs-pro/slides-table-ui/locale/es-ES"), import("@univerjs-pro/slides-thread-comment-ui/locale/es-ES"),
    import("@univerjs-pro/slides-print/locale/es-ES"),
  ]),
  "de-DE": () => Promise.all([
    import("@univerjs/design/locale/de-DE"), import("@univerjs/ui/locale/de-DE"), import("@univerjs/docs-ui/locale/de-DE"),
    import("@univerjs/drawing-ui/locale/de-DE"), import("@univerjs/thread-comment-ui/locale/de-DE"),
    import("@univerjs-pro/slides/locale/de-DE"), import("@univerjs-pro/slides-ui/locale/de-DE"),
    import("@univerjs-pro/chart-ui/locale/de-DE"), import("@univerjs-pro/engine-chart/locale/de-DE"),
    import("@univerjs-pro/shape-editor-ui/locale/de-DE"), import("@univerjs-pro/slides-chart-ui/locale/de-DE"),
    import("@univerjs-pro/slides-table-ui/locale/de-DE"), import("@univerjs-pro/slides-thread-comment-ui/locale/de-DE"),
    import("@univerjs-pro/slides-print/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/design/locale/pt-BR"), import("@univerjs/ui/locale/pt-BR"), import("@univerjs/docs-ui/locale/pt-BR"),
    import("@univerjs/drawing-ui/locale/pt-BR"), import("@univerjs/thread-comment-ui/locale/pt-BR"),
    import("@univerjs-pro/slides/locale/pt-BR"), import("@univerjs-pro/slides-ui/locale/pt-BR"),
    import("@univerjs-pro/chart-ui/locale/pt-BR"), import("@univerjs-pro/engine-chart/locale/pt-BR"),
    import("@univerjs-pro/shape-editor-ui/locale/pt-BR"), import("@univerjs-pro/slides-chart-ui/locale/pt-BR"),
    import("@univerjs-pro/slides-table-ui/locale/pt-BR"), import("@univerjs-pro/slides-thread-comment-ui/locale/pt-BR"),
    import("@univerjs-pro/slides-print/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/design/locale/ar-SA"), import("@univerjs/ui/locale/ar-SA"), import("@univerjs/docs-ui/locale/ar-SA"),
    import("@univerjs/drawing-ui/locale/ar-SA"), import("@univerjs/thread-comment-ui/locale/ar-SA"),
    import("@univerjs-pro/slides/locale/ar-SA"), import("@univerjs-pro/slides-ui/locale/ar-SA"),
    import("@univerjs-pro/chart-ui/locale/ar-SA"), import("@univerjs-pro/engine-chart/locale/ar-SA"),
    import("@univerjs-pro/shape-editor-ui/locale/ar-SA"), import("@univerjs-pro/slides-chart-ui/locale/ar-SA"),
    import("@univerjs-pro/slides-table-ui/locale/ar-SA"), import("@univerjs-pro/slides-thread-comment-ui/locale/ar-SA"),
    import("@univerjs-pro/slides-print/locale/ar-SA"),
  ]),
};

export { SlidePageLayoutTypeEnum };

export interface SlideSession extends EditorSession {
  /** The text of every slide, a blank line between slides. */
  text: () => string;
  /** Appends a slide, optionally built from one of the SDK's preset layouts, and makes it active. */
  addSlide: (layout?: SlidePageLayoutTypeEnum) => unknown;
  /** Inserts a copy of the active slide after it and makes the copy active. */
  duplicateSlide: () => unknown;
  /** Removes the active slide. The last remaining slide is kept. */
  deleteSlide: () => unknown;
  moveSlide: (to: "up" | "down" | "start" | "end") => unknown;
  setBackground: (color: string) => unknown;
  setTheme: (themeId: string) => unknown;
  addText: () => unknown;
  addShape: (type?: ShapeTypeEnum) => unknown;
  addTable: (rows: number, columns: number) => unknown;
  /** With bytes, the source is a Drive part. Otherwise it is a URL or data URL. */
  addImage: (source: string, part?: Blob) => Promise<unknown>;
  present: () => unknown;
  /** Runs an SDK operation that takes the active slide as its target, such as opening one of its panels. */
  onSlide: (operation: string) => unknown;
  // The methods below act on the elements selected on the active slide and return false when nothing is selected.
  selectAll: () => unknown;
  deleteSelected: () => unknown;
  duplicateSelected: () => unknown;
  formatText: (style: TextFormat) => unknown;
  alignOnPage: (edge: PageEdge) => unknown;
  /** Spreads three or more selected elements so the gaps between them are equal. */
  distribute: (axis: "horizontal" | "vertical") => unknown;
  rotate: (degrees: number) => unknown;
  flip: (axis: "horizontal" | "vertical") => unknown;
  reorder: (to: "front" | "back" | "forward" | "backward") => unknown;
  group: () => unknown;
  ungroup: () => unknown;
}

export interface TextFormat {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
  size?: number;
  font?: string;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
}
export type PageEdge = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const mount: MountEditor<SlideSession> = async (container, file, data, options) => {
  const { locale, formFactor } = options;
  const placed = editorLocale(locale);
  const resolvedLicense = resolveLicense(Boolean(options.collaboration));
  // The content's language is the document's own, set on it, not the reader's (GLB-035).
  if (options.collaboration && !options.presentation) markContentLanguage(container, file.id);
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const type = univerLocale(locale);
  const packs = await localePacks[packLanguage(locale)]();
  const phone = !options.readOnly && await phoneFor(formFactor, () => import("./phone.slide"));
  const joined = together && await together.collaborationPlugins("slide", container, true, file.protected, file.id, options.view, options.presentation, file.capabilities);
  const [resolvedLocale, editorLicense] = await Promise.all([placed, resolvedLicense]);
  const univer = new Univer({
    ...editorTheme(),
    locale: type,
    ...resolvedLocale,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
    // Undo across people, permissions and mentions are the collaboration client's.
    ...(together ? { override: [[IUndoRedoService, null], [IAuthzIoService, null], [IMentionIOService, null]] } : {}),
  });
  if (phone) registerForPhone(univer, phone);

  let stopTheme: (() => void) | undefined;
  try {
    // The license goes first: Pro plugins that depend on it would otherwise register it without a key.
    univer.registerPlugin(UniverLicensePlugin, { license: editorLicense });
    univer.registerPlugin(UniverRenderEnginePlugin);
    univer.registerPlugin(UniverUIPlugin, { container, header: false, headerMenu: false, toolbar: false, footer: false });
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverDocsUIPlugin, { toc: false });
    // A collaborated file keeps its pictures on the server: the collaboration client takes their storage over.
    univer.registerPlugin(UniverDrawingPlugin, { override: together ? [[IImageIoService, null]] : [] });
    univer.registerPlugin(UniverDrawingUIPlugin);
    univer.registerPlugin(UniverSlidesPlugin);
    // Chart, table and shape renderers use the Slides UI services even when the original is read-only.
    univer.registerPlugin(UniverSlidesUIPlugin);
    // The rest follows the Univer `all-unit` example: charts and tables, comments, then print.
    univer.registerPlugin(UniverSlidesChartPlugin);
    univer.registerPlugin(UniverSlidesChartUIPlugin);
    univer.registerPlugin(UniverSlidesTablePlugin);
    univer.registerPlugin(UniverSlidesTableUIPlugin);
    univer.registerPlugin(UniverSlidesThreadCommentUIPlugin);
    univer.registerPlugin(UniverSlidesPrintPlugin);
    univer.registerPlugin(UniverWatermarkPlugin);
    registerExchangeClient(univer);
    univer.registerPlugin(UniverSlidesExchangeClientPlugin);
    if (joined) together!.register(univer, joined.plugins);

    const api = FUniver.newAPI(univer);
    stopTheme = syncEditorTheme(api);
    const isCommentEditor = dressComments(univer, api, container, locale);
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) await together.prepare(univer, api, "slide", options, file, container);
    const loaded = together && await together.loadUnit(univer, "slide", file.id, !options.view) ? api.getPresentation(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this presentation.");
    const template = localTemplate(file.templateId, locale);
    const templatePages = !data ? template?.slides?.map(({ title }) =>
      createSlideByLayout({ layoutType: SlidePageLayoutTypeEnum.Blank, name: title })) : undefined;
    const initial = data ? rebindSnapshotUnitId(data as ISlideData, file.id) : undefined;
    const deck = loaded || api.createPresentation({
      ...initial,
      ...(templatePages && {
        slides: Object.fromEntries(templatePages.map((page) => [page.id, page])),
        slideOrder: templatePages.map((page) => page.id),
      }),
      id: file.id,
      name: file.name,
    });
    if (!deck.getActiveSlide()) {
      const first = deck.getSlideByIndex(0);
      if (first) deck.setActiveSlide(first);
    }
    const injector = univer.__getInjector();

    function textBox(slide: FSlide, content: string, left: number, top: number, width: number, size: number, color = "#000000") {
      const shape = slide.insertShape({
        shapeType: api.Enum.ShapeTypeEnum.Rect,
        transform: { left, top, width, height: size * 2 },
        shapeData: {
          fill: { fillType: api.Enum.ShapeFillEnum.NoFill },
          stroke: { lineStrokeType: api.Enum.ShapeLineTypeEnum.NoLine },
        },
      });
      if (shape && "getText" in shape) shape.getText().setText(content).setFontSize(size).setColor(color);
      return shape;
    }

    // A template fills a new file once. A collaborated one starts with it on the server (Editor.tsx).
    if (!together && !data && template?.slides) {
      const { accent, tint } = templateStyles[template.style];
      template.slides.forEach((entry, index) => {
        const slide = deck.getSlideByIndex(index);
        if (!slide) return;
        const { width, height } = slide.getPageSize();
        slide.setBackground({ type: api.Enum.SlideBackgroundTypeEnum.Solid, color: tint });
        textBox(slide, entry.title, width * .1, height * .3, width * .8, 46, accent);
        textBox(slide, entry.subtitle, width * .1, height * .55, width * .8, 24, accent);
      });
    }

    function activeIndex() {
      const active = deck.getActiveSlide();
      return active ? deck.getSlides().findIndex((slide) => slide.getId() === active.getId()) : -1;
    }

    // The bridge between the SDK's selection on the canvas and the application's menus.
    const drawings = injector.get(ISlideDrawingStateService);
    const selectedIds = () => drawings.getSnapshot().selectedIds;
    function selectedElements() {
      const slide = deck.getActiveSlide();
      return slide ? selectedIds().flatMap((id) => slide.getElementById(id) ?? []) : [];
    }
    function selectedTexts() {
      const slide = deck.getActiveSlide();
      return slide ? selectedIds().flatMap((id) => {
        const shape = slide.getShape(id);
        return shape && "getText" in shape ? [shape.getText()] : [];
      }) : [];
    }
    type SelectedElement = ReturnType<typeof selectedElements>[number];
    // Shapes and other page elements expose position through differently named Facade methods.
    function box(element: SelectedElement) {
      const transform = element.getTransform();
      return { left: transform?.left ?? 0, top: transform?.top ?? 0, width: transform?.width ?? 0, height: transform?.height ?? 0 };
    }
    function moveTo(element: SelectedElement, left: number, top: number) {
      if ("setAbsolutePosition" in element) element.setAbsolutePosition(left, top);
      else element.setPosition(left, top);
    }
    const horizontal = { left: HorizontalAlign.LEFT, center: HorizontalAlign.CENTER, right: HorizontalAlign.RIGHT };
    const vertical = { top: VerticalAlign.TOP, middle: VerticalAlign.MIDDLE, bottom: VerticalAlign.BOTTOM };

    function prepareSave() {
      if (hasActiveSlideTextEditor(injector, file.id)) api.syncExecuteCommand(EndSlideTextEditingCommand.id, { unitId: file.id });
    }

    const fresh = () => crypto.randomUUID().slice(0, 8);
    const arrange = {
      front: ArrangeTypeEnum.front, back: ArrangeTypeEnum.back, forward: ArrangeTypeEnum.forward, backward: ArrangeTypeEnum.backward,
    };

    const permissionService = injector.get(IPermissionService);
    if (options.readOnly) {
      setSlidePermissionValue(permissionService, file.id, file.id, UnitAction.Edit, false);
      setSlidePermissionValue(permissionService, file.id, file.id, UnitAction.Comment, false);
      injector.get(ICommandService).beforeCommandExecuted(command => {
        if (command.type === CommandType.MUTATION && command.params && "unitId" in command.params && command.params.unitId === file.id) {
          throw new CustomCommandExecutionError("This presentation is read-only.");
        }
      });
    }

    return {
      api, commands: commandBridge(univer),
      readOnly: (locked) => setSlidePermissionValue(permissionService, file.id, file.id, UnitAction.Edit, !locked),
      ...(together ? { collaboration: together.collaborationState(univer, api, file.id, joined!.openHistory) } : {}),
      // @ in a shape, a text box, a placeholder or a table's cell, on a presentation shared through the workspace server (MN2).
      ...(together && !options.view && !options.presentation ? { mentionHost: { kind: "slide" as const, isCommentEditor, injector, shapes: () => shapeTexts(api, deck.getSlides().flatMap((slide) => [
        ...slide.getElements(),
        ...slide.getTables().flatMap((table) => Array.from({ length: table.getRowCount() * table.getColumnCount() }, (_, at) => table.getCell(Math.floor(at / table.getColumnCount()), at % table.getColumnCount()))
          .filter((cell) => cell !== null)),
      ])) } } : {}),
      focusPassage({ anchor }) {
        if (anchor.kind !== "slide") return false;
        const slide = deck.getSlideById(anchor.slideId);
        if (!slide || slide.getData().visible === false || (anchor.elementId && !slide.getElementById(anchor.elementId))) return false;
        deck.setActiveSlide(slide);
        drawings.selectDrawings({ unitId: file.id, subUnitId: anchor.slideId }, anchor.elementId ? [anchor.elementId] : []);
        return true;
      },
      focusSelectionAnchor(anchor) {
        const match = /^slide:([^:]+)(?::(.+))?$/.exec(anchor.trim());
        if (!match) return false;
        const [, slideId, elementId] = match;
        const slide = deck.getSlideById(slideId);
        if (!slide || slide.getData().visible === false) return false;
        if (elementId && !slide.getElementById(elementId)) return false;
        deck.setActiveSlide(slide);
        drawings.selectDrawings({ unitId: file.id, subUnitId: slideId }, elementId ? [elementId] : []);
        return true;
      },
      focusLinkTarget(target) {
        const raw = target.slide?.trim();
        if (!raw) return false;
        let slide = deck.getSlideById(raw);
        if (!slide && /^\d+$/.test(raw)) {
          const index = Number(raw) - 1;
          if (index >= 0) {
            const visibleSlides = deck.getSlides().filter((entry) => entry.getData().visible !== false);
            slide = visibleSlides[index] ?? deck.getSlideByIndex(index);
          }
        }
        if (!slide || slide.getData().visible === false) return false;
        deck.setActiveSlide(slide);
        return true;
      },
      surface: saved => {
        const active = deck.getActiveSlide();
        const page = active?.getData();
        const title = page?.elementOrder?.map(id => page.elements[id]).find(element =>
          element?.type === PageElementTypeEnum.Placeholder &&
          (element.placeholder.type === PlaceholderTypeEnum.Title || element.placeholder.type === PlaceholderTypeEnum.CenterTitle));
        const canReview = title?.type === PageElementTypeEnum.Placeholder && title.text?.trim() &&
          !title.placeholder.textConfig?.textData && !title.placeholder.textConfig?.textDataByLevel;
        const selection = selectedIds();
        const selected = selection.length === 1 ? page?.elements[selection[0]] : undefined;
        const box = selected && selected.visible !== false && resolveSlideElementTextDocument(selected, { placeholderLevel: "slide" })?.body?.dataStream.trim() ? selected.id : undefined;
        return {
          providerId: providerId("office", "slide"),
          ...(active ? { selection: { slide: active.getId(), ...(box && { element: box }) } } : {}),
          // The saved revision generated slides are added at (BP19), where the service counts revisions; while the
          // person's own changes are still being saved there is none yet, and a standalone snapshot never has one.
          viewState: { presentation: together ? saved ? { revision: deck.getPresentation().getRev() } : { unsaved: true } : { standalone: true } },
          contentRefs: [
            capability("office.slide.read", { id: file.id }, "The slides and speaker notes of the open presentation"),
            ...(active ? [capability("office.slide.read", { id: file.id, slideId: active.getId() }, "The active slide and its speaker notes")] : []),
            ...(active && saved && together && box ? [capability("office.slide.read",
              { id: file.id, slideId: active.getId(), element: box, expectedRevision: deck.getPresentation().getRev() }, "The saved text of the selected slide element")] : []),
            ...(active && saved && together && canReview ? [capability("office.slide.read",
              { id: file.id, slideId: active.getId(), titleRevision: deck.getPresentation().getRev() }, "The saved title of the active slide")] : []),
          ],
        };
      },
      save: () => deck.save(), dispose: () => { stopTheme?.(); univer.dispose(); }, prepareSave,
      exchange: {
        imports: ["pptx", "ppt"],
        importFile: (source) => api.importSlideToSnapshotAsync(source),
        exports: { pptx: () => { prepareSave(); return api.exportSlideBySnapshotAsync(deck.save()); } },
      },
      text: () => deck.getSlides().map((slide) => slide.getElements().flatMap((element) =>
        "getText" in element ? [element.getText().getPlainText() ?? ""] : []).filter(Boolean).join("\n")).join("\n\n") + "\n",
      watermark: watermarkControl(api),
      preview: () => (deck.getSlideByIndex(0)?.getElements().flatMap((element) =>
        "getText" in element ? [element.getText().getPlainText() ?? ""] : []) ?? []).filter(Boolean).join("\n").slice(0, 300),
      zoom: (ratio) => api.executeCommand(SetSlideZoomRatioOperation.id, { unitId: file.id, zoomRatio: ratio }),
      addSlide: (layout) => {
        prepareSave();
        return deck.setActiveSlide(layout === undefined ? deck.appendSlide()
          : deck.appendSlide(createSlideByLayout({ layoutType: layout, name: "" })));
      },
      // Adding and removing slides go through the SDK's commands so that Undo restores them.
      duplicateSlide: () => {
        prepareSave();
        const active = deck.getActiveSlide();
        if (!active) return false;
        // Element IDs are scoped to their slide, so the copy keeps them and only the slide gets a new ID.
        return api.executeCommand(AddSlidePageCommand.id, {
          unitId: file.id, insertIndex: activeIndex() + 1, setActive: true,
          slide: { ...structuredClone(active.getData()), id: fresh() },
        });
      },
      deleteSlide: () => {
        prepareSave();
        const active = deck.getActiveSlide();
        if (!active || deck.getSlides().length < 2) return false;
        return api.executeCommand(RemoveSlidePageCommand.id, { unitId: file.id, subUnitId: active.getId() });
      },
      moveSlide: (to) => {
        prepareSave();
        const active = deck.getActiveSlide();
        const index = activeIndex();
        const last = deck.getSlides().length - 1;
        const target = to === "start" ? 0 : to === "end" ? last : to === "up" ? index - 1 : index + 1;
        if (!active || index < 0 || target < 0 || target > last || target === index) return false;
        return deck.moveSlide(active, target);
      },
      setBackground: (color) =>
        deck.getActiveSlide()?.setBackground({ type: api.Enum.SlideBackgroundTypeEnum.Solid, color }) ?? false,
      setTheme: (themeId) => api.executeCommand("slide.operation.change-theme", { unitId: file.id, themeId }),
      onSlide: (operation) => {
        prepareSave();
        const slide = deck.getActiveSlide();
        return slide ? api.executeCommand(operation, { unitId: file.id, subUnitId: slide.getId() }) : false;
      },
      addImage: async (source, part) => {
        prepareSave();
        const slide = deck.getActiveSlide();
        if (!slide) return false;
        if (!part) return slide.insertImageAsync(source);
        // The SDK's default origin overlaps the title and its default size stretches non-widescreen crops.
        const page = slide.getPageSize();
        const data = slide.getData();
        const title = Object.values(data.elements).find(element => element.type === PageElementTypeEnum.Placeholder &&
          (element.placeholder.type === PlaceholderTypeEnum.Title || element.placeholder.type === PlaceholderTypeEnum.CenterTitle));
        const heading = title && slide.getElementById(title.id)?.getTransform();
        // Inherited placeholders are visible even when the page has no title element of its own.
        const start = Math.min(page.height / 2, Math.max(page.height * .3, (heading?.top ?? 0) + (heading?.height ?? 0)));
        const bitmap = await createImageBitmap(part);
        const scale = Math.min(1, page.width * .8 / bitmap.width, (page.height - start) * .8 / bitmap.height);
        const width = bitmap.width * scale, height = bitmap.height * scale;
        bitmap.close();
        return slide.insertImageAsync(source, {
          imageSourceType: api.Enum.ImageSourceType.UUID, width, height,
          left: (page.width - width) / 2, top: start + (page.height - start - height) / 2,
        });
      },
      addText: () => {
        prepareSave();
        const slide = deck.getActiveSlide();
        return slide ? textBox(slide, "Add your text", 90, 95, 320, 25) : false;
      },
      addShape: (type = ShapeTypeEnum.RoundRect) => {
        prepareSave();
        const line = type === ShapeTypeEnum.Line;
        return deck.getActiveSlide()?.insertShape({
          shapeType: type, transform: { left: 130, top: 170, width: 225, height: line ? 0 : 115 },
          // A line has no interior to fill.
          ...(!line && { shapeData: { fill: { fillType: api.Enum.ShapeFillEnum.SolidFill, color: "#b7d9c7" } } }),
        }) ?? false;
      },
      addTable: (rows, columns) => {
        prepareSave();
        const empty = Array.from({ length: rows }, () => Array.from({ length: columns }, () => ""));
        return deck.getActiveSlide()?.insertTableFromData(empty, { rows, columns }) ?? false;
      },
      present: () => { prepareSave(); return injector.get(ISlidePlaybackService).start({ unitId: file.id }); },
      selectionFormat: () => {
        const run = selectedTexts()[0]?.getRichText()?.getData().body?.textRuns?.[0]?.ts;
        return {
          bold: Boolean(run?.bl), italic: Boolean(run?.it), underline: Boolean(run?.ul?.s),
          strikethrough: Boolean(run?.st?.s), size: run?.fs ?? undefined, font: run?.ff ?? undefined,
        };
      },
      selectAll: () => {
        const slide = deck.getActiveSlide();
        if (!slide) return false;
        return drawings.selectDrawings({ unitId: file.id, subUnitId: slide.getId() }, slide.getElements().map((element) => element.getId()));
      },
      deleteSelected: () => {
        const slide = deck.getActiveSlide();
        const elements = selectedElements();
        if (!slide || !elements.length) return false;
        drawings.clearSelection();
        return elements.every((element) => slide.deleteElement(element));
      },
      duplicateSelected: () => {
        const slide = deck.getActiveSlide();
        const elements = selectedElements();
        if (!slide || !elements.length) return false;
        const stored = slide.getData().elements;
        const copies = elements.flatMap((element) => {
          const data = stored[element.getId()];
          if (!data) return [];
          const { left, top } = box(element);
          const copy = slide.insertElement({ ...structuredClone(data), id: crypto.randomUUID().slice(0, 8) });
          moveTo(copy, left + 20, top + 20);
          return [copy.getId()];
        });
        if (!copies.length) return false;
        return drawings.selectDrawings({ unitId: file.id, subUnitId: slide.getId() }, copies);
      },
      formatText: (style) => {
        const texts = selectedTexts();
        if (!texts.length) return false;
        for (const text of texts) {
          if (style.bold !== undefined) text.setBold(style.bold);
          if (style.italic !== undefined) text.setItalic(style.italic);
          if (style.underline !== undefined) text.setUnderline(style.underline);
          if (style.strikethrough !== undefined) text.setStrikethrough(style.strikethrough);
          if (style.color) text.setColor(style.color);
          if (style.size) text.setFontSize(style.size);
          if (style.font) text.setFontFamily(style.font);
          if (style.align) text.setHorizontalAlign(horizontal[style.align]);
          if (style.valign) text.setVerticalAlign(vertical[style.valign]);
        }
        return true;
      },
      alignOnPage: (edge) => {
        const slide = deck.getActiveSlide();
        const elements = selectedElements();
        if (!slide || !elements.length) return false;
        const page = slide.getPageSize();
        for (const element of elements) {
          const { left, top, width, height } = box(element);
          moveTo(element,
            edge === "left" ? 0 : edge === "center" ? (page.width - width) / 2 : edge === "right" ? page.width - width : left,
            edge === "top" ? 0 : edge === "middle" ? (page.height - height) / 2 : edge === "bottom" ? page.height - height : top,
          );
        }
        return true;
      },
      distribute: (axis) => {
        const elements = selectedElements();
        if (elements.length < 3) return false;
        const [start, size] = axis === "horizontal" ? ["left", "width"] as const : ["top", "height"] as const;
        const sorted = elements.map((element) => ({ element, box: box(element) })).sort((a, b) => a.box[start] - b.box[start]);
        const first = sorted[0].box;
        const last = sorted[sorted.length - 1].box;
        const occupied = sorted.reduce((total, { box }) => total + box[size], 0);
        const gap = (last[start] + last[size] - first[start] - occupied) / (sorted.length - 1);
        let position = first[start];
        for (const { element, box } of sorted) {
          moveTo(element, axis === "horizontal" ? position : box.left, axis === "horizontal" ? box.top : position);
          position += box[size] + gap;
        }
        return true;
      },
      rotate: (degrees) => {
        const elements = selectedElements();
        for (const element of elements) element.setTransform({ rotation: ((element.getTransform()?.rotation ?? 0) + degrees + 360) % 360 });
        return elements.length > 0;
      },
      flip: (axis) => {
        const elements = selectedElements();
        for (const element of elements) {
          const transform = element.getTransform();
          element.setTransform(axis === "horizontal" ? { flipX: !transform?.flipX } : { flipY: !transform?.flipY });
        }
        return elements.length > 0;
      },
      reorder: (to) => {
        const slide = deck.getActiveSlide();
        const ids = selectedIds();
        if (!slide || !ids.length) return false;
        return api.executeCommand("slide.operation.arrange-drawing", {
          unitId: file.id, subUnitId: slide.getId(), drawingIds: ids, arrangeType: arrange[to],
        });
      },
      group: () => {
        const slide = deck.getActiveSlide();
        const elements = selectedElements();
        return slide && elements.length > 1 ? slide.group(elements) : false;
      },
      ungroup: () => {
        const slide = deck.getActiveSlide();
        const groups = slide?.getGroups().filter((group) => selectedIds().includes(group.getId())) ?? [];
        if (!slide || !groups.length) return false;
        groups.forEach((group) => slide.ungroup(group));
        return true;
      },
    };
  } catch (error) {
    stopTheme?.();
    univer.dispose();
    throw error;
  }
};
