import { mergeLocales, Univer } from "@univerjs/core";
import { FUniver } from "@univerjs/core/facade";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import { createSlideByLayout, SetSlideZoomRatioOperation, SlidePageLayoutTypeEnum, UniverSlidesPlugin, type ISlideData } from "@univerjs-pro/slides";
import type { FSlide } from "@univerjs-pro/slides/facade";
import { EndSlideTextEditingCommand, hasActiveSlideTextEditor, ISlidePlaybackService, UniverSlidesUIPlugin } from "@univerjs-pro/slides-ui";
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
}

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
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
