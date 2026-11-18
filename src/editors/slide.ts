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

export interface SlideSession extends EditorSession {
  addSlide: () => unknown;
  addText: () => unknown;
  addShape: () => unknown;
  present: () => unknown;
}

export const mount: MountEditor<SlideSession> = async (container, file, data, { locale }) => {
  const type = univerLocale(locale);
  const packs = await localePacks[locale]();
  const univer = new Univer({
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

    function prepareSave() {
      if (hasActiveSlideTextEditor(injector, file.id)) api.syncExecuteCommand(EndSlideTextEditingCommand.id, { unitId: file.id });
    }

    return {
      api, commands: commandBridge(univer),
      save: () => deck.save(), dispose: () => univer.dispose(), prepareSave,
      preview: () => (deck.getSlideByIndex(0)?.getElements().flatMap((element) =>
        "getText" in element ? [element.getText().getPlainText() ?? ""] : []) ?? []).filter(Boolean).join("\n").slice(0, 300),
      zoom: (ratio) => api.executeCommand(SetSlideZoomRatioOperation.id, { unitId: file.id, zoomRatio: ratio }),
      addSlide: () => {
        prepareSave();
        return deck.setActiveSlide(deck.appendSlide());
      },
      addText: () => {
        prepareSave();
        const slide = deck.getActiveSlide();
        return slide ? textBox(slide, "Add your text", 90, 95, 320, 25) : false;
      },
      addShape: () => {
        prepareSave();
        return deck.getActiveSlide()?.insertShape({
          shapeType: api.Enum.ShapeTypeEnum.RoundRect, transform: { left: 130, top: 170, width: 225, height: 115 },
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
