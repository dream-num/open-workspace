import { getBoardsEmptySnapshot, UniverBoardsPlugin } from "@univerjs-pro/boards";
import { UniverBoardsChartPlugin } from "@univerjs-pro/boards-chart";
import { UniverBoardsChartUIPlugin } from "@univerjs-pro/boards-chart-ui";
import { UniverBoardsMindPlugin } from "@univerjs-pro/boards-mind";
import { UniverBoardsMindUIPlugin } from "@univerjs-pro/boards-mind-ui";
import { UniverBoardsTablePlugin } from "@univerjs-pro/boards-table";
import { UniverBoardsTableUIPlugin } from "@univerjs-pro/boards-table-ui";
import { UniverBoardsUIPlugin } from "@univerjs-pro/boards-ui";
import { UniverDocsLatexPlugin } from "@univerjs-pro/docs-latex";
import { UniverDocsLatexUIPlugin } from "@univerjs-pro/docs-latex-ui";
import { UniverInkPlugin } from "@univerjs-pro/ink";
import { UniverInkUIPlugin } from "@univerjs-pro/ink-ui";
import { UniverDocsPlugin } from "@univerjs/docs";
import { UniverDocsUIPlugin } from "@univerjs/docs-ui";
import { UniverUIPlugin } from "@univerjs/ui";
import "@univerjs/docs-ui/lib/index.css";
import "@univerjs/drawing-ui/lib/index.css";
import "@univerjs-pro/chart-ui/lib/index.css";
import "@univerjs-pro/shape-editor-ui/lib/index.css";
import "@univerjs-pro/ink-ui/lib/index.css";
import "@univerjs-pro/docs-latex-ui/lib/index.css";
import "@univerjs-pro/boards-ui/lib/index.css";
import "@univerjs-pro/boards-chart-ui/lib/index.css";
import "@univerjs-pro/boards-mind-ui/lib/index.css";
import "@univerjs-pro/boards-table-ui/lib/index.css";
import "@univerjs-pro/boards/facade";
import "@univerjs-pro/boards-chart/facade";
import "@univerjs-pro/boards-mind/facade";
import "@univerjs-pro/boards-table/facade";
import "@univerjs-pro/chart-ui/facade";
import "@univerjs-pro/docs-latex/facade";
import "@univerjs-pro/engine-chart/facade";
import { commandBridge } from "./commands";
import { createProUniver } from "./pro";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { fileMenu, fullScreen, helpMenu, undoRedo } from "./shared";
import type { MenuGroup } from "../ui/menu";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs/drawing-ui/locale/en-US"), import("@univerjs-pro/shape-editor-ui/locale/en-US"),
    import("@univerjs-pro/boards-ui/locale/en-US"), import("@univerjs-pro/boards-chart-ui/locale/en-US"),
    import("@univerjs-pro/boards-mind-ui/locale/en-US"), import("@univerjs-pro/boards-table-ui/locale/en-US"),
    import("@univerjs-pro/chart-ui/locale/en-US"), import("@univerjs-pro/docs-latex-ui/locale/en-US"),
    import("@univerjs-pro/engine-chart/locale/en-US"), import("@univerjs-pro/ink-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs/drawing-ui/locale/zh-CN"), import("@univerjs-pro/shape-editor-ui/locale/zh-CN"),
    import("@univerjs-pro/boards-ui/locale/zh-CN"), import("@univerjs-pro/boards-chart-ui/locale/zh-CN"),
    import("@univerjs-pro/boards-mind-ui/locale/zh-CN"), import("@univerjs-pro/boards-table-ui/locale/zh-CN"),
    import("@univerjs-pro/chart-ui/locale/zh-CN"), import("@univerjs-pro/docs-latex-ui/locale/zh-CN"),
    import("@univerjs-pro/engine-chart/locale/zh-CN"), import("@univerjs-pro/ink-ui/locale/zh-CN"),
  ]),
};

export type BoardSession = EditorSession;

export const mount: MountEditor<BoardSession> = async (container, file, data, { locale }) => {
  const { univer, newAPI } = await createProUniver(locale, localePacks[locale]());
  try {
    // The Board keeps its own layout: the canvas tool strip and settings menu are the SDK's interface.
    univer.registerPlugin(UniverUIPlugin, { container, ribbonType: "grid", header: false, toolbar: false, footer: false });
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverDocsUIPlugin);
    univer.registerPlugin(UniverBoardsPlugin);
    univer.registerPlugin(UniverBoardsUIPlugin);
    univer.registerPlugin(UniverDocsLatexPlugin);
    univer.registerPlugin(UniverDocsLatexUIPlugin);
    univer.registerPlugin(UniverInkPlugin);
    univer.registerPlugin(UniverInkUIPlugin);
    univer.registerPlugin(UniverBoardsChartPlugin);
    univer.registerPlugin(UniverBoardsChartUIPlugin);
    univer.registerPlugin(UniverBoardsMindPlugin);
    univer.registerPlugin(UniverBoardsMindUIPlugin);
    univer.registerPlugin(UniverBoardsTablePlugin);
    univer.registerPlugin(UniverBoardsTableUIPlugin);

    const api = newAPI();
    type Data = NonNullable<Parameters<typeof api.createBoard>[0]>;
    const board = api.createBoard({ ...(data as Data | undefined ?? getBoardsEmptySnapshot(file.id, file.name)), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      save: () => board.save(), dispose: () => univer.dispose(),
      preview: () => `${Object.keys(board.getElements()).length}`,
      zoom: () => undefined,
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<BoardSession>;

export function menus(): MenuGroup<Context>[] {
  return [
    fileMenu<BoardSession>(),
    { id: "edit", label: "Edit", entries: undoRedo<BoardSession>() },
    { id: "view", label: "View", entries: [fullScreen<BoardSession>()] },
    helpMenu<BoardSession>(),
  ];
}

export const toolbar = () => [];
