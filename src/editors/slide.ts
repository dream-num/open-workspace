import { HorizontalAlign, mergeLocales, Univer, VerticalAlign } from "@univerjs/core";
import { FUniver } from "@univerjs/core/facade";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import { createSlideByLayout, ReorderSlideElementsCommand, SetSlideZoomRatioOperation, SlidePageLayoutTypeEnum, UniverSlidesPlugin, type ISlideData } from "@univerjs-pro/slides";
import type { FSlide } from "@univerjs-pro/slides/facade";
import { EndSlideTextEditingCommand, hasActiveSlideTextEditor, ISlideDrawingStateService, ISlidePlaybackService, UniverSlidesUIPlugin } from "@univerjs-pro/slides-ui";
import { UniverDocsPlugin } from "@univerjs/docs";
import { UniverDocsUIPlugin } from "@univerjs/docs-ui";
import { UniverDrawingPlugin } from "@univerjs/drawing";
import { UniverDrawingUIPlugin } from "@univerjs/drawing-ui";
import { UniverRenderEnginePlugin } from "@univerjs/engine-render";
import { UniverUIPlugin } from "@univerjs/ui";
import "@univerjs/design/lib/index.css";
import "@univerjs/ui/lib/index.css";
import "@univerjs/docs-ui/lib/index.css";
import "@univerjs/drawing-ui/lib/index.css";
import "@univerjs-pro/slides-ui/lib/index.css";
import "@univerjs-pro/slides/facade";
import { templateById } from "../templates";
import { commandBridge, univerLocale } from "./commands";
import { googleTheme } from "./theme";
import type { EditorSession, MountEditor } from "./session";

export { actions, menus, toolbar } from "./slide.menus";

// Each plugin that renders UI text ships its own locale pack; only the active language is loaded.
const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs/drawing-ui/locale/en-US"), import("@univerjs-pro/slides/locale/en-US"), import("@univerjs-pro/slides-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs/drawing-ui/locale/zh-CN"), import("@univerjs-pro/slides/locale/zh-CN"), import("@univerjs-pro/slides-ui/locale/zh-CN"),
  ]),
};

export const shapeKinds = ["Rect", "RoundRect", "Ellipse", "Triangle", "Diamond", "RightArrow", "Star5"] as const;
export type ShapeKind = (typeof shapeKinds)[number];
export { SlidePageLayoutTypeEnum };

export interface SlideSession extends EditorSession {
  /** Appends a slide, optionally built from one of the SDK's preset layouts, and makes it active. */
  addSlide: (layout?: SlidePageLayoutTypeEnum) => unknown;
  /** Removes the active slide. The last remaining slide is kept. */
  deleteSlide: () => unknown;
  moveSlide: (to: "up" | "down" | "start" | "end") => unknown;
  setBackground: (color: string) => unknown;
  addText: () => unknown;
  addShape: (kind?: ShapeKind) => unknown;
  /** Inserts an image from a URL or data URL into the active slide. */
  addImage: (source: string) => Promise<unknown>;
  present: () => unknown;
  // The methods below act on the elements selected on the active slide and return false when nothing is selected.
  selectAll: () => unknown;
  deleteSelected: () => unknown;
  duplicateSelected: () => unknown;
  formatText: (style: TextFormat) => unknown;
  alignOnPage: (edge: PageEdge) => unknown;
  reorder: (to: "front" | "back") => unknown;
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
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
}
export type PageEdge = "left" | "center" | "right" | "top" | "middle" | "bottom";

export const mount: MountEditor<SlideSession> = async (container, file, data, { locale }) => {
  const type = univerLocale(locale);
  const packs = await localePacks[locale]();
  const univer = new Univer({
    theme: googleTheme,
    locale: type,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
  });

  try {
    // The license goes first: Pro plugins that depend on it would otherwise register it without a key.
    univer.registerPlugin(UniverLicensePlugin, { license: import.meta.env.VITE_UNIVER_LICENSE });
    univer.registerPlugin(UniverRenderEnginePlugin);
    univer.registerPlugin(UniverUIPlugin, { container, header: false, headerMenu: false, toolbar: false, footer: false });
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverDocsUIPlugin, { toc: false });
    univer.registerPlugin(UniverDrawingPlugin);
    univer.registerPlugin(UniverDrawingUIPlugin);
    univer.registerPlugin(UniverSlidesPlugin);
    univer.registerPlugin(UniverSlidesUIPlugin, { editor: { enabled: true } });

    const api = FUniver.newAPI(univer);
    const template = templateById(file.templateId);
    const templatePages = !data ? template?.slides?.map(({ title }) =>
      createSlideByLayout({ layoutType: SlidePageLayoutTypeEnum.Blank, name: title })) : undefined;
    const deck = api.createPresentation({
      ...data as ISlideData | undefined,
      ...(templatePages && {
        slides: Object.fromEntries(templatePages.map((page) => [page.id, page])),
        slideOrder: templatePages.map((page) => page.id),
      }),
      id: file.id,
      name: file.name,
    });
    const injector = univer.__getInjector();

    function textBox(slide: FSlide, content: string, left: number, top: number, width: number, size: number) {
      const shape = slide.insertShape({
        shapeType: api.Enum.ShapeTypeEnum.Rect,
        transform: { left, top, width, height: size * 2 },
        shapeData: {
          fill: { fillType: api.Enum.ShapeFillEnum.NoFill },
          stroke: { lineStrokeType: api.Enum.ShapeLineTypeEnum.NoLine },
        },
      });
      if (shape && "getText" in shape) shape.getText().setText(content).setFontSize(size).setColor("#21443e");
      return shape;
    }

    if (!data && template?.slides) {
      template.slides.forEach((entry, index) => {
        const slide = deck.getSlideByIndex(index);
        if (!slide) return;
        const { width, height } = slide.getPageSize();
        slide.setBackground({ type: api.Enum.SlideBackgroundTypeEnum.Solid,
          color: template.style === "clay" ? "#f8e5da" : template.style === "violet" ? "#eae0f5" : "#e0ece6" });
        textBox(slide, entry.title, width * .1, height * .3, width * .8, 46);
        textBox(slide, entry.subtitle, width * .1, height * .55, width * .8, 24);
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

    return {
      api, commands: commandBridge(univer),
      save: () => deck.save(), dispose: () => univer.dispose(), prepareSave,
      preview: () => (deck.getSlideByIndex(0)?.getElements().flatMap((element) =>
        "getText" in element ? [element.getText().getPlainText() ?? ""] : []) ?? []).filter(Boolean).join("\n").slice(0, 300),
      zoom: (ratio) => api.executeCommand(SetSlideZoomRatioOperation.id, { unitId: file.id, zoomRatio: ratio }),
      addSlide: (layout) => {
        prepareSave();
        return deck.setActiveSlide(layout === undefined ? deck.appendSlide()
          : deck.appendSlide(createSlideByLayout({ layoutType: layout, name: "" })));
      },
      deleteSlide: () => {
        prepareSave();
        const active = deck.getActiveSlide();
        const index = activeIndex();
        if (!active || deck.getSlides().length < 2) return false;
        const removed = deck.deleteSlide(active);
        const next = deck.getSlideByIndex(Math.max(0, index - 1));
        if (removed && next) deck.setActiveSlide(next);
        return removed;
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
      addImage: async (source) => {
        prepareSave();
        return await deck.getActiveSlide()?.insertImageAsync(source) ?? false;
      },
      addText: () => {
        prepareSave();
        const slide = deck.getActiveSlide();
        return slide ? textBox(slide, "Add your text", 90, 95, 320, 25) : false;
      },
      addShape: (kind = "RoundRect") => {
        prepareSave();
        return deck.getActiveSlide()?.insertShape({
          shapeType: api.Enum.ShapeTypeEnum[kind], transform: { left: 130, top: 170, width: 225, height: 115 },
          shapeData: { fill: { fillType: api.Enum.ShapeFillEnum.SolidFill, color: "#b7d9c7" } },
        }) ?? false;
      },
      present: () => { prepareSave(); return injector.get(ISlidePlaybackService).start({ unitId: file.id }); },
      selectionFormat: () => {
        const run = selectedTexts()[0]?.getRichText()?.getData().body?.textRuns?.[0]?.ts;
        return {
          bold: Boolean(run?.bl), italic: Boolean(run?.it), underline: Boolean(run?.ul?.s),
          strikethrough: Boolean(run?.st?.s), size: run?.fs ?? undefined,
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
      reorder: (to) => {
        const slide = deck.getActiveSlide();
        const moving = new Set(selectedIds());
        if (!slide || !moving.size) return false;
        const ids = slide.getElements().map((element) => element.getId());
        const rest = ids.filter((id) => !moving.has(id));
        const picked = ids.filter((id) => moving.has(id));
        return api.executeCommand(ReorderSlideElementsCommand.id, {
          unitId: file.id, subUnitId: slide.getId(), drawingIds: to === "front" ? [...rest, ...picked] : [...picked, ...rest],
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
    univer.dispose();
    throw error;
  }
};
