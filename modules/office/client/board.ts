import { BoardElementType, getBoardsEmptySnapshot, IBoardElementService, UniverBoardsPlugin } from "@univerjs-pro/boards";
import { UniverBoardsChartPlugin } from "@univerjs-pro/boards-chart";
import { UniverBoardsChartUIPlugin } from "@univerjs-pro/boards-chart-ui";
import { UniverBoardsLatexUIPlugin } from "@univerjs-pro/boards-latex-ui";
import { UniverBoardsMindPlugin } from "@univerjs-pro/boards-mind";
import { UniverBoardsMindUIPlugin } from "@univerjs-pro/boards-mind-ui";
import { UniverBoardsResourcesPlugin } from "@univerjs-pro/boards-resources";
import { UniverBoardsResourcesUIPlugin } from "@univerjs-pro/boards-resources-ui";
import { UniverBoardsTablePlugin } from "@univerjs-pro/boards-table";
import { UniverBoardsPrintPlugin } from "@univerjs-pro/boards-print";
import { UniverBoardsTableUIPlugin } from "@univerjs-pro/boards-table-ui";
import { UniverBoardsThreadCommentUIPlugin } from "@univerjs-pro/boards-thread-comment-ui";
import { BoardInteractionMode, BoardTextEditingService, SetBoardInteractionModeOperation, UniverBoardsUIPlugin } from "@univerjs-pro/boards-ui";
import { UniverResourcesPlugin } from "@univerjs-pro/resources";
import { UniverResourcesUIPlugin } from "@univerjs-pro/resources-ui";
import { createInternalEditorID, ObjectPermissionService } from "@univerjs/core";
import { filter, take } from "rxjs";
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
import "@univerjs-pro/resources-ui/lib/index.css";
import "@univerjs-pro/boards-resources-ui/lib/index.css";
import "@univerjs-pro/boards-table-ui/lib/index.css";
import "@univerjs/thread-comment-ui/lib/index.css";
import "@univerjs-pro/boards-thread-comment-ui/lib/index.css";
import "@univerjs-pro/boards-print/lib/index.css";
import "@univerjs-pro/boards/facade";
import "@univerjs-pro/boards-ui/facade";
import "@univerjs-pro/boards-chart/facade";
import "@univerjs-pro/boards-mind/facade";
import "@univerjs-pro/boards-table/facade";
import "@univerjs-pro/chart-ui/facade";
import "@univerjs-pro/docs-latex/facade";
import "@univerjs-pro/engine-chart/facade";
import { shapeTexts, type ShapeText } from "./mention-shapes";
import { dressComments } from "./comment-look";
import { commandBridge, packLanguage } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { createProUniver } from "./pro";
import { syncEditorTheme } from "./theme";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { accessibilityEntry, commandEntry, commandRun, exportEntry, fileMenu, fullScreen, helpMenu, notificationSettingsEntry, undoRedo } from "./shared";
import { translate } from "@open-workspace/client-core/i18n";
import { routes } from "@open-workspace/client-core/server";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import { phoneFor } from "./phone";
import { boardResourceRegistrations } from "./board-resources";
import { rebindSnapshotUnitId } from "./snapshot-unit";

// Boards uses the same internal document for shapes, standalone text and connector labels.
const BOARD_TEXT = createInternalEditorID("BOARD_SHAPE_TEXT");

export const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs/drawing-ui/locale/en-US"), import("@univerjs-pro/shape-editor-ui/locale/en-US"),
    import("@univerjs-pro/boards-ui/locale/en-US"), import("@univerjs-pro/boards-chart-ui/locale/en-US"),
    import("@univerjs-pro/boards-mind-ui/locale/en-US"), import("@univerjs-pro/boards-table-ui/locale/en-US"),
    import("@univerjs-pro/resources-ui/locale/en-US"), import("@univerjs-pro/boards-resources-ui/locale/en-US"),
    import("@univerjs-pro/chart-ui/locale/en-US"), import("@univerjs-pro/docs-latex-ui/locale/en-US"),
    import("@univerjs-pro/engine-chart/locale/en-US"), import("@univerjs-pro/ink-ui/locale/en-US"),
    import("@univerjs/thread-comment-ui/locale/en-US"), import("@univerjs-pro/boards-thread-comment-ui/locale/en-US"),
    import("@univerjs-pro/boards-print/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs/drawing-ui/locale/zh-CN"), import("@univerjs-pro/shape-editor-ui/locale/zh-CN"),
    import("@univerjs-pro/boards-ui/locale/zh-CN"), import("@univerjs-pro/boards-chart-ui/locale/zh-CN"),
    import("@univerjs-pro/boards-mind-ui/locale/zh-CN"), import("@univerjs-pro/boards-table-ui/locale/zh-CN"),
    import("@univerjs-pro/resources-ui/locale/zh-CN"), import("@univerjs-pro/boards-resources-ui/locale/zh-CN"),
    import("@univerjs-pro/chart-ui/locale/zh-CN"), import("@univerjs-pro/docs-latex-ui/locale/zh-CN"),
    import("@univerjs-pro/engine-chart/locale/zh-CN"), import("@univerjs-pro/ink-ui/locale/zh-CN"),
    import("@univerjs/thread-comment-ui/locale/zh-CN"), import("@univerjs-pro/boards-thread-comment-ui/locale/zh-CN"),
    import("@univerjs-pro/boards-print/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/design/locale/ja-JP"), import("@univerjs/ui/locale/ja-JP"), import("@univerjs/docs-ui/locale/ja-JP"),
    import("@univerjs/drawing-ui/locale/ja-JP"), import("@univerjs-pro/shape-editor-ui/locale/ja-JP"),
    import("@univerjs-pro/boards-ui/locale/ja-JP"), import("@univerjs-pro/boards-chart-ui/locale/ja-JP"),
    import("@univerjs-pro/boards-mind-ui/locale/ja-JP"), import("@univerjs-pro/boards-table-ui/locale/ja-JP"),
    import("@univerjs-pro/resources-ui/locale/ja-JP"), import("@univerjs-pro/boards-resources-ui/locale/ja-JP"),
    import("@univerjs-pro/chart-ui/locale/ja-JP"), import("@univerjs-pro/docs-latex-ui/locale/ja-JP"),
    import("@univerjs-pro/engine-chart/locale/ja-JP"), import("@univerjs-pro/ink-ui/locale/ja-JP"),
    import("@univerjs/thread-comment-ui/locale/ja-JP"), import("@univerjs-pro/boards-thread-comment-ui/locale/ja-JP"),
    import("@univerjs-pro/boards-print/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/design/locale/zh-TW"), import("@univerjs/ui/locale/zh-TW"), import("@univerjs/docs-ui/locale/zh-TW"),
    import("@univerjs/drawing-ui/locale/zh-TW"), import("@univerjs-pro/shape-editor-ui/locale/zh-TW"),
    import("@univerjs-pro/boards-ui/locale/zh-TW"), import("@univerjs-pro/boards-chart-ui/locale/zh-TW"),
    import("@univerjs-pro/boards-mind-ui/locale/zh-TW"), import("@univerjs-pro/boards-table-ui/locale/zh-TW"),
    import("@univerjs-pro/resources-ui/locale/zh-TW"), import("@univerjs-pro/boards-resources-ui/locale/zh-TW"),
    import("@univerjs-pro/chart-ui/locale/zh-TW"), import("@univerjs-pro/docs-latex-ui/locale/zh-TW"),
    import("@univerjs-pro/engine-chart/locale/zh-TW"), import("@univerjs-pro/ink-ui/locale/zh-TW"),
    import("@univerjs/thread-comment-ui/locale/zh-TW"), import("@univerjs-pro/boards-thread-comment-ui/locale/zh-TW"),
    import("@univerjs-pro/boards-print/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/design/locale/ko-KR"), import("@univerjs/ui/locale/ko-KR"), import("@univerjs/docs-ui/locale/ko-KR"),
    import("@univerjs/drawing-ui/locale/ko-KR"), import("@univerjs-pro/shape-editor-ui/locale/ko-KR"),
    import("@univerjs-pro/boards-ui/locale/ko-KR"), import("@univerjs-pro/boards-chart-ui/locale/ko-KR"),
    import("@univerjs-pro/boards-mind-ui/locale/ko-KR"), import("@univerjs-pro/boards-table-ui/locale/ko-KR"),
    import("@univerjs-pro/resources-ui/locale/ko-KR"), import("@univerjs-pro/boards-resources-ui/locale/ko-KR"),
    import("@univerjs-pro/chart-ui/locale/ko-KR"), import("@univerjs-pro/docs-latex-ui/locale/ko-KR"),
    import("@univerjs-pro/engine-chart/locale/ko-KR"), import("@univerjs-pro/ink-ui/locale/ko-KR"),
    import("@univerjs/thread-comment-ui/locale/ko-KR"), import("@univerjs-pro/boards-thread-comment-ui/locale/ko-KR"),
    import("@univerjs-pro/boards-print/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/design/locale/fr-FR"), import("@univerjs/ui/locale/fr-FR"), import("@univerjs/docs-ui/locale/fr-FR"),
    import("@univerjs/drawing-ui/locale/fr-FR"), import("@univerjs-pro/shape-editor-ui/locale/fr-FR"),
    import("@univerjs-pro/boards-ui/locale/fr-FR"), import("@univerjs-pro/boards-chart-ui/locale/fr-FR"),
    import("@univerjs-pro/boards-mind-ui/locale/fr-FR"), import("@univerjs-pro/boards-table-ui/locale/fr-FR"),
    import("@univerjs-pro/resources-ui/locale/fr-FR"), import("@univerjs-pro/boards-resources-ui/locale/fr-FR"),
    import("@univerjs-pro/chart-ui/locale/fr-FR"), import("@univerjs-pro/docs-latex-ui/locale/fr-FR"),
    import("@univerjs-pro/engine-chart/locale/fr-FR"), import("@univerjs-pro/ink-ui/locale/fr-FR"),
    import("@univerjs/thread-comment-ui/locale/fr-FR"), import("@univerjs-pro/boards-thread-comment-ui/locale/fr-FR"),
    import("@univerjs-pro/boards-print/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/design/locale/es-ES"), import("@univerjs/ui/locale/es-ES"), import("@univerjs/docs-ui/locale/es-ES"),
    import("@univerjs/drawing-ui/locale/es-ES"), import("@univerjs-pro/shape-editor-ui/locale/es-ES"),
    import("@univerjs-pro/boards-ui/locale/es-ES"), import("@univerjs-pro/boards-chart-ui/locale/es-ES"),
    import("@univerjs-pro/boards-mind-ui/locale/es-ES"), import("@univerjs-pro/boards-table-ui/locale/es-ES"),
    import("@univerjs-pro/resources-ui/locale/es-ES"), import("@univerjs-pro/boards-resources-ui/locale/es-ES"),
    import("@univerjs-pro/chart-ui/locale/es-ES"), import("@univerjs-pro/docs-latex-ui/locale/es-ES"),
    import("@univerjs-pro/engine-chart/locale/es-ES"), import("@univerjs-pro/ink-ui/locale/es-ES"),
    import("@univerjs/thread-comment-ui/locale/es-ES"), import("@univerjs-pro/boards-thread-comment-ui/locale/es-ES"),
    import("@univerjs-pro/boards-print/locale/es-ES"),
  ]),
  "de-DE": () => Promise.all([
    import("@univerjs/design/locale/de-DE"), import("@univerjs/ui/locale/de-DE"), import("@univerjs/docs-ui/locale/de-DE"),
    import("@univerjs/drawing-ui/locale/de-DE"), import("@univerjs-pro/shape-editor-ui/locale/de-DE"),
    import("@univerjs-pro/boards-ui/locale/de-DE"), import("@univerjs-pro/boards-chart-ui/locale/de-DE"),
    import("@univerjs-pro/boards-mind-ui/locale/de-DE"), import("@univerjs-pro/boards-table-ui/locale/de-DE"),
    import("@univerjs-pro/resources-ui/locale/de-DE"), import("@univerjs-pro/boards-resources-ui/locale/de-DE"),
    import("@univerjs-pro/chart-ui/locale/de-DE"), import("@univerjs-pro/docs-latex-ui/locale/de-DE"),
    import("@univerjs-pro/engine-chart/locale/de-DE"), import("@univerjs-pro/ink-ui/locale/de-DE"),
    import("@univerjs/thread-comment-ui/locale/de-DE"), import("@univerjs-pro/boards-thread-comment-ui/locale/de-DE"),
    import("@univerjs-pro/boards-print/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/design/locale/pt-BR"), import("@univerjs/ui/locale/pt-BR"), import("@univerjs/docs-ui/locale/pt-BR"),
    import("@univerjs/drawing-ui/locale/pt-BR"), import("@univerjs-pro/shape-editor-ui/locale/pt-BR"),
    import("@univerjs-pro/boards-ui/locale/pt-BR"), import("@univerjs-pro/boards-chart-ui/locale/pt-BR"),
    import("@univerjs-pro/boards-mind-ui/locale/pt-BR"), import("@univerjs-pro/boards-table-ui/locale/pt-BR"),
    import("@univerjs-pro/resources-ui/locale/pt-BR"), import("@univerjs-pro/boards-resources-ui/locale/pt-BR"),
    import("@univerjs-pro/chart-ui/locale/pt-BR"), import("@univerjs-pro/docs-latex-ui/locale/pt-BR"),
    import("@univerjs-pro/engine-chart/locale/pt-BR"), import("@univerjs-pro/ink-ui/locale/pt-BR"),
    import("@univerjs/thread-comment-ui/locale/pt-BR"), import("@univerjs-pro/boards-thread-comment-ui/locale/pt-BR"),
    import("@univerjs-pro/boards-print/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/design/locale/ar-SA"), import("@univerjs/ui/locale/ar-SA"), import("@univerjs/docs-ui/locale/ar-SA"),
    import("@univerjs/drawing-ui/locale/ar-SA"), import("@univerjs-pro/shape-editor-ui/locale/ar-SA"),
    import("@univerjs-pro/boards-ui/locale/ar-SA"), import("@univerjs-pro/boards-chart-ui/locale/ar-SA"),
    import("@univerjs-pro/boards-mind-ui/locale/ar-SA"), import("@univerjs-pro/boards-table-ui/locale/ar-SA"),
    import("@univerjs-pro/resources-ui/locale/ar-SA"), import("@univerjs-pro/boards-resources-ui/locale/ar-SA"),
    import("@univerjs-pro/chart-ui/locale/ar-SA"), import("@univerjs-pro/docs-latex-ui/locale/ar-SA"),
    import("@univerjs-pro/engine-chart/locale/ar-SA"), import("@univerjs-pro/ink-ui/locale/ar-SA"),
    import("@univerjs/thread-comment-ui/locale/ar-SA"), import("@univerjs-pro/boards-thread-comment-ui/locale/ar-SA"),
    import("@univerjs-pro/boards-print/locale/ar-SA"),
  ]),
};

export interface BoardSession extends EditorSession {
  /** Opens the SDK's chart dialog for the active page. */
  insertChart: () => unknown;
}

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export function registerBoardCanvas(univer: import("@univerjs/core").Univer, container: HTMLElement, locale: string) {
  // The Board keeps its own layout: the canvas tool strip and settings menu are the SDK's interface.
  univer.registerPlugin(UniverUIPlugin, { container, ribbonType: "grid", header: false, toolbar: false, footer: false });
  univer.registerPlugin(UniverDocsPlugin);
  univer.registerPlugin(UniverDocsUIPlugin);
  univer.registerPlugin(UniverBoardsPlugin);
  univer.registerPlugin(UniverBoardsUIPlugin);
  univer.registerPlugin(UniverDocsLatexPlugin);
  univer.registerPlugin(UniverDocsLatexUIPlugin);
  univer.registerPlugin(UniverBoardsLatexUIPlugin);
  univer.registerPlugin(UniverInkPlugin);
  univer.registerPlugin(UniverInkUIPlugin);
  univer.registerPlugin(UniverBoardsChartPlugin);
  univer.registerPlugin(UniverBoardsChartUIPlugin);
  univer.registerPlugin(UniverBoardsMindPlugin);
  univer.registerPlugin(UniverBoardsMindUIPlugin);
  univer.registerPlugin(UniverBoardsTablePlugin);
  univer.registerPlugin(UniverBoardsTableUIPlugin);
  univer.registerPlugin(UniverResourcesPlugin, { registrations: boardResourceRegistrations(locale) });
  univer.registerPlugin(UniverBoardsResourcesPlugin);
  univer.registerPlugin(UniverResourcesUIPlugin);
  univer.registerPlugin(UniverBoardsResourcesUIPlugin);
}

export const mount: MountEditor<BoardSession> = async (container, file, data, options) => {
  const { locale, formFactor } = options;
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const joined = together && await together.collaborationPlugins("board", container, false, file.protected, file.id, options.view);
  const phone = await phoneFor(formFactor, () => import("./phone.board"));
  const { univer, newAPI } = await createProUniver(locale, localePacks[packLanguage(locale)](), phone, Boolean(together));
  let stopTheme: (() => void) | undefined;
  try {
    registerBoardCanvas(univer, container, locale);
    univer.registerPlugin(UniverBoardsThreadCommentUIPlugin);
    univer.registerPlugin(UniverBoardsPrintPlugin);
    if (joined) together!.register(univer, joined.plugins);

    const api = newAPI();
    const injector = univer.__getInjector();
    stopTheme = syncEditorTheme(api);
    const isCommentEditor = dressComments(univer, api, container, locale);
    type Data = NonNullable<Parameters<typeof api.createBoard>[0]>;
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) {
      await together.prepare(univer, api, "board", options, file, container);
      if (!options.readOnly && !options.view && !options.presentation) {
        // The board starts in Viewing while its permissions load. The SDK checks edit permission again when entering Editing.
        const permissions = injector.get(ObjectPermissionService);
        const initial = permissions.unitChanges$.pipe(filter((unitId) => unitId === file.id), take(1)).subscribe(() => {
          void api.executeCommand(SetBoardInteractionModeOperation.id, { unitId: file.id, mode: BoardInteractionMode.Editing });
        });
        univer.onDispose(() => initial.unsubscribe());
      }
    }
    const loaded = together && await together.loadUnit(univer, "board", file.id, !options.view) ? api.getBoard(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this whiteboard.");
    const initial = getBoardsEmptySnapshot(file.id, file.name);
    if (!together && !data && file.templateId) {
      await (await import("./board-starters")).populateBoard(initial, file.templateId);
    }
    const board = loaded || api.createBoard({ ...(data ? rebindSnapshotUnitId(data as Data, file.id) : initial), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      ...(together ? { collaboration: together.collaborationState(univer, api, file.id, joined!.openHistory) } : {}),
      ...(together && !options.view && !options.presentation ? { mentionHost: {
        kind: "board" as const, isCommentEditor, injector,
        isShapeEditor(editorId: string) {
          if (editorId !== BOARD_TEXT) return false;
          const editing = injector.get(BoardTextEditingService).getEditing();
          if (!editing?.visible || editing.unitId !== file.id) return false;
          const type = injector.get(IBoardElementService).getElementById(file.id, editing.subUnitId, editing.shapeId)?.element.type;
          return type === BoardElementType.Shape || type === BoardElementType.Text;
        },
        shapes(): ShapeText[] {
          // Standalone text has its own rich-text Facade, separate from the common Shape handles.
          const texts = shapeTexts(api, board.getShapes());
          for (const element of Object.values(board.getElements())) {
            if (element.type !== BoardElementType.Text) continue;
            texts.push({
              data: () => board.getTextContent(element.id)?.getData(),
              write: (data) => { board.setTextContent(element.id, api.newRichTextFromDocumentData(data)); },
            });
          }
          return texts;
        },
      } } : {}),
      focusPassage({ anchor }) {
        if (anchor.kind !== "boardElement") return false;
        const data = board.getData(), pageId = data.activePageId ?? data.pageOrder[0];
        if ((anchor.pageId && anchor.pageId !== pageId) || !board.getElement(anchor.elementId)) return false;
        return board.focusElement(anchor.elementId, { x: container.clientWidth / 2, y: container.clientHeight / 2 });
      },
      save: () => board.save(), dispose: () => { stopTheme?.(); univer.dispose(); },
      // The Server SDK's Exchange Service rejects boards, so the workspace server converts this one with exchange-node.
      exchange: { imports: [], exports: { pptx: async () => {
        const response = await fetch(window.location.origin + routes.boardExport, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(board.save()),
        });
        if (!response.ok) {
          const message: string = (await response.json().catch(() => undefined))?.message ?? `HTTP ${response.status}`;
          throw new Error(/no exportable elements/.test(message) ? translate("office.theWhiteboardHasNothingToExport", locale) : message);
        }
        return response.blob();
      } } },
      preview: () => `${Object.keys(board.getElements()).length}`,
      zoom: () => undefined,
      insertChart: () => {
        const { activePageId, pageOrder } = board.getData();
        return api.executeCommand(commands.chart, { unitId: file.id, subUnitId: activePageId ?? pageOrder[0], left: 160, top: 120 });
      },
    };
  } catch (error) {
    stopTheme?.();
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<BoardSession>;

// Commands of the Board plugins, by ID.
const commands = {
  print: "boards-print.operation.print",
  exportImage: "boards-print.operation.export-image",
  cut: "board.operation.cut-selection",
  copy: "board.operation.copy-selection",
  deleteSelection: "board.operation.delete-selection",
  chart: "board.operation.insert.open-chart-dialog",
  comment: "board.operation.start-comment-placement",
  commentPanel: "board.operation.open-comment-panel",
} as const;

export function menus(session: BoardSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: string, shortcut?: string) => commandEntry(session, id, label, target, { shortcut });
  return [
    fileMenu<BoardSession>({
      kind: "board",
      downloads: [
        exportEntry("Microsoft PowerPoint (.pptx)", "pptx"),
        commandEntry(session, "file.download.png", "PNG image (.png)", commands.exportImage, { params: { format: "png" } }),
        commandEntry(session, "file.download.jpeg", "JPEG image (.jpeg)", commands.exportImage, { params: { format: "jpeg" } }),
      ],
      print: commandRun(session, commands.print),
    }),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<BoardSession>(),
      "separator",
      command("edit.cut", "Cut", commands.cut, "Mod+X"),
      command("edit.copy", "Copy", commands.copy, "Mod+C"),
      command("edit.delete", "Delete", commands.deleteSelection),
    ] },
    { id: "view", label: "View", entries: [
      command("view.comments", "Comments", commands.commentPanel),
      "separator",
      fullScreen<BoardSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      { id: "insert.chart", label: "Chart", reason: "plugin",
        run: session.commands.has(commands.chart) ? ({ session }) => session.insertChart() : undefined },
      command("insert.comment", "Comment", commands.comment, "Mod+Alt+M"),
    ] },
    { id: "tools", label: "Tools", entries: [
      notificationSettingsEntry<BoardSession>(),
      accessibilityEntry<BoardSession>(),
    ] },
    helpMenu(session),
  ];
}

export const toolbar = () => [];
