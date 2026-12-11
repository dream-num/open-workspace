import { useEffect, useId, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  CommandType, DOCS_FORMULA_BAR_EDITOR_UNIT_ID_KEY, DOCS_NORMAL_EDITOR_UNIT_ID_KEY, generateRandomId, ICommandService, isCommentEditorID, IUniverInstanceService,
  type DocumentDataModel, type ICellData, type IDisposable, type Injector, type Workbook,
} from "@univerjs/core";
import { DocSelectionManagerService, RichTextEditingMutation, SetTextSelectionsOperation, type IRichTextEditingMutationParams } from "@univerjs/docs";
import { DocCanvasPopManagerService, IEditorService, ReplaceSelectionCommand } from "@univerjs/docs-ui";
import { IThreadCommentDataSourceService, ThreadCommentModel, UpdateCommentCommand } from "@univerjs/thread-comment";
import { ComponentManager, IShortcutService, KeyCode } from "@univerjs/ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { MentionNotice, mentionMade } from "@open-workspace/client-core/people/MentionNotice";
import { PeopleList, usePeopleSearch, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { rememberPick } from "@open-workspace/client-core/people/directory";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { mentionHoldCapabilities, type PendingMention, type PendingMentions } from "@open-workspace/core/mention";
import { officeMentionAnchorOf } from "@open-workspace/core/office-mention";
import { onAgentPage } from "./agent-page";
import { worktreeIn } from "./collaboration";
import { commentMentionBody, settlingMentions, withoutCommentMention } from "./comment-mentions";
import { isShapeEditor, type ShapeText } from "./mention-shapes";
import { mentionBody, mentionQuery, mentionSpans, withoutSpan, writableName, type MentionQuery } from "./mention-text";
import "./mentions.css";

/*
 * @ in the text of the editors (MN2; decision 0094, points 1 and 4; PEO-003, PEO-004). Typing @ at the start of a word
 * in a document's body, header or footer, in a cell or in the formula bar, or in the text of a shape of any of the
 * three editors, opens the workspace's one mention panel, the
 * people list Chat and To-dos use, filled from the directory; picking a person replaces the @ and what followed it by a
 * `FIELD` with the person's id in its instruction (mention-text.ts). In a cell that is a formula the panel does not open.
 *
 * Nobody is told from here: the server reads the field from the committed content and the notifications module holds
 * it for the organization's delay. The page shows MN1's notice, and its Undo also takes the field out of the text, so
 * that what was undone is not left in the document looking like a mention.
 *
 * In a comment, of any of the editors, the same panel writes the SDK's own mention of a comment instead, and nobody is
 * mentioned until the comment is sent (MN3; comment-mentions.ts).
 *
 * The panel is drawn in the SDK's own popup beside the text, which follows the canvas as it scrolls; its keys are
 * taken before the editor sees them while it is open, as a list that owns them does.
 */

/**
 * Where the editors take mentions: the document's own text, a cell's editor and the formula bar, the text of shapes, and
 * the comments of all five. A smart table and a whiteboard take them in comments alone.
 */
export interface MentionHost {
  kind: "doc" | "sheet" | "slide" | "base" | "board";
  injector: Injector;
  /** The texts of the document's shapes, for Undo to take a mention out of them. */
  shapes?(): ShapeText[];
}

interface Asking { editorId: string; segmentId: string; query: MentionQuery; sheetCell: boolean }
interface PanelState { asking?: Asking; active: number; results: PickerEntry[] }

const PANEL = "workspace.office.mention-panel";
const SHEET_EDITORS = new Set([DOCS_NORMAL_EDITOR_UNIT_ID_KEY, DOCS_FORMULA_BAR_EDITOR_UNIT_ID_KEY]);

/** The panel and the notice for one open document; answers how to stop them. */
export function watchMentions(container: HTMLElement, host: MentionHost, file: { id: string }): () => void {
  const { injector } = host;
  const commands = injector.get(ICommandService);
  const instances = injector.get(IUniverInstanceService);
  const selections = injector.get(DocSelectionManagerService);
  const popups = injector.get(DocCanvasPopManagerService);
  const editors = injector.has(IEditorService) ? injector.get(IEditorService) : undefined;

  /* ---- what the panel shows, kept here and read by the panel's component ---- */
  let state: PanelState = { active: 0, results: [] };
  const listeners = new Set<() => void>();
  const set = (next: Partial<PanelState>) => { state = { ...state, ...next }; for (const listener of [...listeners]) listener(); };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  /** The @ a person closed the panel on with Escape: it stays closed until they type another. */
  let dismissed: string | undefined;
  /** While the panel writes a mention, its own edit asks for nobody. */
  let writing = false;
  let popup: IDisposable | undefined;
  let attachedAt: string | undefined;

  const close = () => {
    popup?.dispose();
    popup = undefined;
    attachedAt = undefined;
    if (state.asking) set({ asking: undefined, active: 0, results: [] });
  };

  /** The text an editor holds, and its caret, when it is one collapsed caret in text. */
  function caretIn(editorId: string) {
    const ranges = selections.getTextRanges({ unitId: editorId, subUnitId: editorId }) ?? [];
    const range = ranges.find((entry) => entry.isActive) ?? ranges[0];
    if (!range || !range.collapsed || ranges.length > 1) return undefined;
    const unit = instances.getUnit<DocumentDataModel>(editorId);
    const model = range.segmentId ? unit?.getSelfOrHeaderFooterModel(range.segmentId) : unit;
    return model ? { body: model.getBody(), caret: range.startOffset, segmentId: range.segmentId ?? "" } : undefined;
  }

  /** What the editor that took the typing asks for now, if anything. */
  function askingIn(editorId: string): Asking | undefined {
    const sheetCell = SHEET_EDITORS.has(editorId);
    // In Sheets the cell's editor and the formula bar mirror each other: only the one with the focus asks.
    if (sheetCell && editors && editors.getFocusEditor()?.getEditorId() !== editorId) return undefined;
    const at = caretIn(editorId);
    const query = at && mentionQuery(at.body, at.caret, sheetCell);
    return query ? { editorId, segmentId: at.segmentId, query, sheetCell } : undefined;
  }

  function look(editorId: string) {
    const asking = askingIn(editorId);
    const key = asking && `${asking.editorId}:${asking.segmentId}:${asking.query.start}`;
    if (!asking || key === dismissed) { if (!asking) dismissed = undefined; close(); return; }
    set({ asking, ...(state.asking?.query.search !== asking.query.search ? { active: 0 } : {}) });
    if (attachedAt === key) return;
    popup?.dispose();
    attachedAt = key;
    // Under the @ itself, so that the list stays where the question began as the person types on.
    popup = popups.attachPopupToRange({ startOffset: asking.query.start, endOffset: asking.query.start + 1, collapsed: false, segmentId: asking.segmentId },
      { componentKey: PANEL, direction: "vertical", onClickOutside: () => close() }, asking.editorId);
  }

  /**
   * The document's revision here, which holds nothing of a mention about to be written: the server reads the history
   * from it on to tell a mention put back from one newly picked. Nothing where the page edits a worktree, whose revisions are its own.
   */
  function knownRevision() {
    if (worktreeIn(file.id) || onAgentPage(file.id, window.location.hash)) return {};
    const revision = instances.getUnit(file.id)?.getRev();
    return revision === undefined ? {} : { revision };
  }

  /** Writes the picked person in place of the question, if the question is still the one the list was for. */
  async function pick(entry: PickerEntry) {
    const asked = state.asking;
    if (!asked || entry.kind !== "person" || !writableName(entry.name)) return;
    const now = askingIn(asked.editorId);
    close();
    if (!now || now.query.start !== asked.query.start || now.segmentId !== asked.segmentId) return;
    rememberPick(entry);
    writing = true;
    try {
      const mentionId = generateRandomId(12), inComment = isCommentEditorID(now.editorId);
      if (inComment) picked.set(mentionId, entry.id);
      const done = await commands.executeCommand(ReplaceSelectionCommand.id, {
        unitId: now.editorId, segmentId: now.segmentId,
        selection: { startOffset: now.query.start, endOffset: now.query.caret, collapsed: false },
        body: inComment ? commentMentionBody({ id: entry.id, name: entry.name }, { unit: file.id, mentionId })
          : mentionBody({ id: entry.id, name: entry.name }, { unit: file.id, mentionId, ...knownRevision() }),
      });
      // A draft mentions nobody: the notice waits until the comment is sent.
      if (inComment) return;
      // The notice asks the server what it holds for the author: the mention is held once the change is committed.
      if (done) { showNotice(); window.setTimeout(mentionMade, 100); }
    } finally {
      writing = false;
    }
  }

  /**
   * The list's keys, before the editor takes them: moving, picking with Enter or Tab, and closing with Escape. They are
   * the SDK's own shortcuts, of a priority above the editor's, held only while the panel is open: the SDK resolves its
   * shortcuts before anything else on the page hears the key.
   */
  const KEY_COMMAND = "workspace.office.mention-panel.key";
  const keyed = (key: string) => {
    if (!state.asking) return false;
    const { results, active } = state;
    if (key === "ArrowDown" || key === "ArrowUp") {
      if (results.length) set({ active: (active + (key === "ArrowDown" ? 1 : results.length - 1)) % results.length });
    } else if (key === "Escape") {
      const { editorId, segmentId, query } = state.asking;
      dismissed = `${editorId}:${segmentId}:${query.start}`;
      close();
    } else if (results[active]) void pick(results[active]);
    return true;
  };
  const shortcuts = injector.get(IShortcutService);
  const keys: IDisposable[] = [commands.registerCommand({ id: KEY_COMMAND, type: CommandType.OPERATION, handler: (_accessor, params?: { key?: string }) => keyed(params?.key ?? "") }),
    ...([[KeyCode.ENTER, "Enter"], [KeyCode.TAB, "Tab"], [KeyCode.ARROW_UP, "ArrowUp"], [KeyCode.ARROW_DOWN, "ArrowDown"], [KeyCode.ESC, "Escape"]] as const).map(([binding, key]) =>
      shortcuts.registerShortcut({ id: KEY_COMMAND, binding, priority: 100_000, staticParameters: { key },
        preconditions: () => Boolean(state.asking) && (key === "Escape" || key.startsWith("Arrow") ? true : Boolean(state.results[state.active])) }))];

  /** The panel, in the SDK's popup: the workspace's own list of people. */
  function Panel() {
    const t = useT();
    const id = useId();
    const shown = useSyncExternalStore(subscribe, () => state);
    const found = usePeopleSearch(shown.asking?.query.search, { kinds: ["person"] });
    const results = found.results.filter((entry) => entry.kind === "person");
    useEffect(() => { set({ results, active: Math.min(state.active, Math.max(0, results.length - 1)) }); }, [found.results]); // eslint-disable-line react-hooks/exhaustive-deps
    if (!shown.asking) return null;
    return <div className="pp-popup office-mention-panel" data-testid="office-mention-panel">
      <PeopleList id={`${id}-people`} label={t("workspace.people.mention")} results={results} active={shown.active} loading={found.loading} failed={found.failed}
        more={found.more} onPick={(entry) => void pick(entry)} onActive={(index) => set({ active: index })}/>
    </div>;
  }
  const registered = injector.get(ComponentManager).register(PANEL, Panel);

  /* ---- what a comment is sent with ---- */
  /** The people picked in drafts here, by the mention's own id, until the comment that names them is kept. */
  const picked = new Map<string, string>();
  const comments = injector.has(IThreadCommentDataSourceService) ? injector.get(IThreadCommentDataSourceService) : undefined;
  const source = comments?.dataSource;
  if (comments && source) {
    comments.dataSource = settlingMentions(source, {
      unit: file.id, picked, newId: () => generateRandomId(12),
      former: (comment) => injector.get(ThreadCommentModel).getComment(comment.unitId, comment.subUnitId, comment.id)?.text,
      sent: () => { showNotice(); window.setTimeout(mentionMade, 100); },
    });
  }

  /* ---- what is typed, wherever the person types it ---- */
  const inText = host.kind === "doc" || host.kind === "sheet" || host.kind === "slide";
  const takes = (unitId: string) => isCommentEditorID(unitId) || (inText && (unitId === file.id ? host.kind === "doc" : isShapeEditor(unitId) || (host.kind === "sheet" && SHEET_EDITORS.has(unitId))));
  /** The shape editor that was typed in last. Its text is the shape's once the editor closes, so Undo looks there too. */
  let shapeEditor: string | undefined;
  let pending = 0;
  const later = (editorId: string) => {
    // The selection settles after the edit that moved it.
    window.clearTimeout(pending);
    pending = window.setTimeout(() => look(editorId), 0);
  };
  const typing = commands.onCommandExecuted((command, options) => {
    if (writing || options?.fromCollab) return;
    if (command.id === RichTextEditingMutation.id) {
      const params = command.params as IRichTextEditingMutationParams | undefined;
      if (!params || params.isSync) return;
      if (isShapeEditor(params.unitId)) shapeEditor = params.unitId;
      if (takes(params.unitId)) later(params.unitId);
    } else if (command.id === SetTextSelectionsOperation.id && state.asking) {
      const unitId = (command.params as { unitId?: string } | undefined)?.unitId;
      if (unitId === state.asking.editorId) later(unitId);
    }
  });

  /* ---- the notice after a mention, and Undo taking the mention out of the text ---- */
  async function takeOutOfText(unitId: string, segmentId: string, mentionId: string) {
    const unit = instances.getUnit<DocumentDataModel>(unitId);
    for (const span of mentionSpans((segmentId ? unit?.getSelfOrHeaderFooterModel(segmentId) : unit)?.getBody(), mentionId)) {
      await commands.executeCommand(ReplaceSelectionCommand.id, {
        unitId, segmentId, selection: { startOffset: span.start, endOffset: span.end, collapsed: false }, body: { dataStream: "" },
      });
    }
  }
  async function takeOutOfComment(commentId: string, person: string) {
    const comment = injector.get(ThreadCommentModel).getUnit(file.id).flatMap((thread) => [thread.root, ...thread.children]).find((each) => each.id === commentId);
    if (!comment) return;
    const text = withoutCommentMention(comment.text, person);
    await commands.executeCommand(UpdateCommentCommand.id, { unitId: file.id, subUnitId: comment.subUnitId, payload: { commentId, text: structuredClone(text) } });
  }
  async function takeOut(mentions: PendingMention[]) {
    for (const mention of mentions) {
      const anchor = officeMentionAnchorOf(mention.anchor);
      if (!anchor || anchor.unit !== file.id || mention.resource?.id !== file.id) continue;
      if (anchor.place === "comment") { await takeOutOfComment(anchor.mentionId, mention.person.id); continue; }
      // Every copy of it, wherever it stands now: a mention pasted or moved keeps its id.
      if (anchor.place === "text" && host.kind === "doc") {
        const unit = instances.getUnit<DocumentDataModel>(file.id);
        const segments = ["", ...Object.keys(unit?.getSnapshot().headers ?? {}), ...Object.keys(unit?.getSnapshot().footers ?? {})];
        for (const segmentId of segments) await takeOutOfText(file.id, segmentId, anchor.mentionId);
      } else if (anchor.place === "shape") {
        if (shapeEditor) await takeOutOfText(shapeEditor, "", anchor.mentionId);
        for (const shape of host.shapes?.() ?? []) {
          const data = shape.data();
          let body = data?.body;
          const spans = mentionSpans(body, anchor.mentionId);
          if (!data || !body || !spans.length) continue;
          for (const span of spans) body = withoutSpan(body, span.start, span.end);
          shape.write({ ...data, body });
        }
      } else if (anchor.place === "cell" && host.kind === "sheet") {
        const workbook = instances.getUnit<Workbook>(file.id);
        for (const sheet of workbook?.getSheets() ?? []) {
          const cells: { row: number; column: number; cell: ICellData }[] = [];
          sheet.getCellMatrix().forValue((row, column, cell) => {
            if (cell?.p?.body && mentionSpans(cell.p.body, anchor.mentionId).length) cells.push({ row, column, cell });
          });
          for (const { row, column, cell } of cells) {
            let body = cell.p!.body!;
            for (const span of mentionSpans(body, anchor.mentionId)) body = withoutSpan(body, span.start, span.end);
            await commands.executeCommand("sheet.command.set-range-values", {
              unitId: file.id, subUnitId: sheet.getSheetId(),
              range: { startRow: row, endRow: row, startColumn: column, endColumn: column },
              value: { p: { ...cell.p, body } },
            });
          }
        }
      }
    }
  }
  // The notice, with its live region, is put in the page once there is something for it to say: after a pick here, or
  // when the author opens the document again while a mention of theirs in it is still held. An editor where nobody
  // mentions anyone keeps no second status region beside the save status.
  let holder: HTMLDivElement | undefined;
  let root: Root | undefined;
  let stopped = false;
  const showNotice = () => {
    if (root || stopped) return;
    holder = document.createElement("div");
    holder.dataset.officeMentions = "1";
    container.append(holder);
    root = createRoot(holder);
    root.render(<MentionNotice app="office" resource={{ type: FILE_RESOURCE_TYPE, id: file.id }} onUndone={(mentions) => void takeOut(mentions)}/>);
  };
  void callCapability<PendingMentions>(mentionHoldCapabilities.pending)
    .then((answer) => { if (answer.mentions.some((mention) => mention.resource?.id === file.id)) showNotice(); })
    .catch(() => { /* Without the notifications module nothing is held, and there is nothing to show. */ });

  return () => {
    window.clearTimeout(pending);
    for (const key of keys) key.dispose();
    typing.dispose();
    if (comments && source) comments.dataSource = source;
    close();
    registered.dispose();
    stopped = true;
    const kept = root, place = holder;
    root = undefined;
    queueMicrotask(() => { kept?.unmount(); place?.remove(); });
  };
}
