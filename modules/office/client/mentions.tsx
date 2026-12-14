import { useLayoutEffect, useId, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  CommandType, DOCS_FORMULA_BAR_EDITOR_UNIT_ID_KEY, DOCS_NORMAL_EDITOR_UNIT_ID_KEY, generateRandomId, ICommandService, IUniverInstanceService,
  type DocumentDataModel, type ICellData, type IDisposable, type Injector, type Workbook,
} from "@univerjs/core";
import { DocSelectionManagerService, RichTextEditingMutation, SetTextSelectionsOperation, type IRichTextEditingMutationParams } from "@univerjs/docs";
import { DocCanvasPopManagerService, IEditorService, ReplaceSelectionCommand } from "@univerjs/docs-ui";
import type { FUniver } from "@univerjs/core/facade";
import { IShortcutService, KeyCode, MetaKeys } from "@univerjs/ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { MentionNotice, mentionMade } from "@open-workspace/client-core/people/MentionNotice";
import { PeopleList, usePeopleSearch, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { Bell, BellOff } from "@open-workspace/client-core/ui/icons";
import { rememberPick } from "@open-workspace/client-core/people/directory";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { mentionHoldCapabilities, type PendingMention, type PendingMentions } from "@open-workspace/core/mention";
import { officeMentionAnchorOf } from "@open-workspace/core/office-mention";
import { watchMentionCards } from "./mention-cards";
import { watchMentionSetting, type MentionSetting } from "./mention-preference";
import { mentionAccess } from "./mention-access";
import { commentMentionField } from "./comment-mention-field";
import { isShapeEditor, type ShapeText } from "./mention-shapes";
import { mentionBody, mentionQuery, mentionSpans, withoutSpan, writableName, type MentionQuery } from "./mention-text";
import "./mentions.css";

/*
 * @ in the text of the editors (MN2; decision 0094, points 1 and 4; PEO-003, PEO-004). Typing @ at the start of a word
 * in a document's body, header or footer, in a cell or in the formula bar, or in the text of a shape of any of the
 * four editors, opens the workspace's one mention panel, the
 * people list Chat and To-dos use, filled from the directory; picking a person replaces the @ and what followed it by a
 * `FIELD` with the person's id in its instruction (mention-text.ts). In a cell that is a formula the panel does not open.
 *
 * Nobody is told from here: the server reads the field from the committed content and the notifications module holds
 * it for the organization's delay. The page shows MN1's notice, and its Undo also takes the field out of the text, so
 * that what was undone is not left in the document looking like a mention.
 *
 * In a comment, of any of the editors, the same panel writes the SDK's own mention of a comment instead, and nobody is
 * mentioned until the comment is sent (MN3; comment-mention-field.ts).
 *
 * The panel is drawn in the SDK's own popup beside the text, which follows the canvas as it scrolls; its keys are
 * taken before the editor sees them while it is open, as a list that owns them does.
 */

/**
 * Where the editors take mentions: the document's own text, a cell's editor and the formula bar, the text of shapes, and
 * the comments of all five.
 */
export interface MentionHost {
  kind: "doc" | "sheet" | "slide" | "base" | "board";
  injector: Injector;
  isCommentEditor(editorId: string): boolean;
  /** Hosts that reuse one editor for other types of content can narrow which shapes accept mentions. */
  isShapeEditor?(editorId: string): boolean;
  /** The texts of the document's shapes, for Undo to take a mention out of them. */
  shapes?(): ShapeText[];
}

interface Asking { editorId: string; segmentId: string; query: MentionQuery; sheetCell: boolean }
interface PanelState { setting?: MentionSetting; asking?: Asking; active: number; results: PickerEntry[] }

const PANEL = "workspace.office.mention-panel";
const SHEET_EDITORS = new Set([DOCS_NORMAL_EDITOR_UNIT_ID_KEY, DOCS_FORMULA_BAR_EDITOR_UNIT_ID_KEY]);

/** The panel and the notice for one open document; answers how to stop them. */
export function watchMentions(container: HTMLElement, host: MentionHost, file: { id: string }, api: FUniver): () => void {
  const { injector } = host;
  const access = mentionAccess(container, file.id);
  const commands = injector.get(ICommandService);
  const instances = injector.get(IUniverInstanceService);
  const selections = injector.get(DocSelectionManagerService);
  const popups = injector.get(DocCanvasPopManagerService);
  const editors = injector.has(IEditorService) ? injector.get(IEditorService) : undefined;

  /* ---- what the panel shows, kept here and read by the panel's component ---- */
  let state: PanelState = { active: 0, results: [] };
  const listeners = new Set<() => void>();
  const set = (next: Partial<PanelState>) => { state = { ...state, ...next }; for (const listener of [...listeners]) listener(); };
  const preference = watchMentionSetting(api, (setting) => set({ setting }));
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  /** The @ a person closed the panel on with Escape: it stays closed until they type another. */
  let dismissed: { editorId: string; segmentId: string; at: number } | undefined;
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
    const left = dismissed && asking && dismissed.editorId === asking.editorId && dismissed.segmentId === asking.segmentId && dismissed.at === asking.query.start;
    if (!asking || left) { close(); return; }
    const changed = attachedAt !== key || state.asking?.query.search !== asking.query.search;
    set({ asking, ...(changed ? { active: 0, results: [] } : {}) });
    if (attachedAt === key) return;
    popup?.dispose();
    attachedAt = key;
    // Under the @ itself, so that the list stays where the question began as the person types on.
    popup = popups.attachPopupToRange({ startOffset: asking.query.start, endOffset: asking.query.start + 1, collapsed: false, segmentId: asking.segmentId },
      { componentKey: PANEL, direction: "vertical", onClickOutside: () => close() }, asking.editorId);
  }

  /** Forgets the @ the panel was closed on once it is deleted: one typed in its place, however soon, is another. */
  function forgetDismissed(editorId: string) {
    if (dismissed?.editorId !== editorId) return;
    const unit = instances.getUnit<DocumentDataModel>(editorId);
    const model = dismissed.segmentId ? unit?.getSelfOrHeaderFooterModel(dismissed.segmentId) : unit;
    if (model?.getBody()?.dataStream[dismissed.at] !== "@") dismissed = undefined;
  }

  /** Writes the picked person in place of the question, if the question is still the one the list was for. */
  async function pick(entry: PickerEntry) {
    const asked = state.asking;
    if (!asked || !state.results.includes(entry) || entry.kind !== "person" || !writableName(entry.name)) return;
    const now = askingIn(asked.editorId);
    if (!now || now.query.start !== asked.query.start || now.segmentId !== asked.segmentId) { close(); return; }
    // The editor can already contain another keystroke before the selection listener runs.
    if (now.query.search !== asked.query.search) { look(now.editorId); return; }
    const inComment = host.isCommentEditor(now.editorId);
    const person = { id: entry.id, name: entry.name };
    const quiet = state.setting?.quiet ?? true;
    // A person may keep typing while Drive checks access. Only replace the original query.
    const original = caretIn(now.editorId)?.body?.dataStream;
    const choice = await access.choose(person, close, () => {
      const current = state.asking;
      return current?.editorId === now.editorId && current.segmentId === now.segmentId
        && current.query.start === now.query.start && current.query.search.startsWith(now.query.search);
    });
    if (choice === "cancel") return;
    if (inComment && !host.isCommentEditor(now.editorId)) { close(); return; }
    const unit = instances.getUnit<DocumentDataModel>(now.editorId);
    const model = now.segmentId ? unit?.getSelfOrHeaderFooterModel(now.segmentId) : unit;
    const current = mentionQuery(model?.getBody(), now.query.caret, now.sheetCell);
    if (!current || current.start !== now.query.start || current.search !== now.query.search) { close(); return; }
    const at = caretIn(now.editorId);
    const extra = at && at.segmentId === now.segmentId ? at.caret - now.query.caret : 0;
    if (extra > 0 && (original === undefined || at?.body?.dataStream.slice(at.caret) !== original.slice(now.query.caret))) {
      close();
      return;
    }
    rememberPick(entry);
    writing = true;
    try {
      const withoutNotifying = quiet || choice === "quiet";
      const body = inComment ? comments.body(person, withoutNotifying) : mentionBody(person, { unit: file.id, mentionId: generateRandomId(12), withoutNotifying });
      const end = now.query.start + body.dataStream.length + extra;
      const done = await commands.executeCommand(ReplaceSelectionCommand.id, {
        unitId: now.editorId, segmentId: now.segmentId,
        selection: { startOffset: now.query.start, endOffset: now.query.caret, collapsed: false },
        body, textRanges: extra > 0 ? [{ startOffset: end, endOffset: end, collapsed: true, segmentId: now.segmentId }] : undefined,
      });
      // A draft mentions nobody: the notice waits until the comment is sent.
      if (inComment || withoutNotifying) return;
      // The notice asks the server what it holds for the author: the mention is held once the change is committed.
      if (done) { showNotice(); window.setTimeout(mentionMade, 100); }
    } finally {
      close();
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
    if (key === "Alt+M") {
      if (state.setting) void preference.toggle();
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      if (results.length) set({ active: (active + (key === "ArrowDown" ? 1 : results.length - 1)) % results.length });
    } else if (key === "Escape") {
      const { editorId, segmentId, query } = state.asking;
      dismissed = { editorId, segmentId, at: query.start };
      close();
    } else if (results[active]) void pick(results[active]);
    return true;
  };
  const shortcuts = injector.get(IShortcutService);
  const keys: IDisposable[] = [commands.registerCommand({ id: KEY_COMMAND, type: CommandType.OPERATION, handler: (_accessor, params?: { key?: string }) => keyed(params?.key ?? "") }),
    ...([[KeyCode.ENTER, "Enter"], [KeyCode.TAB, "Tab"], [KeyCode.ARROW_UP, "ArrowUp"], [KeyCode.ARROW_DOWN, "ArrowDown"], [KeyCode.ESC, "Escape"], [MetaKeys.ALT | KeyCode.M, "Alt+M"]] as const).map(([binding, key]) =>
      shortcuts.registerShortcut({ id: KEY_COMMAND, binding, priority: 100_000, staticParameters: { key },
        // Enter and Tab must not fall through to the editor while a replacement search is pending.
        preconditions: () => Boolean(state.asking) }))];

  // A fresh list per query keeps the previous search's options out of both mouse and keyboard selection.
  function Candidates({ search, active }: { search: string; active: number }) {
    const t = useT();
    const id = useId();
    const found = usePeopleSearch(search, { kinds: ["person"] });
    useLayoutEffect(() => {
      if (state.asking?.query.search === search) set({ results: found.results });
    }, [found.results, search]);
    return <PeopleList id={id} label={t("workspace.people.mention")} results={found.results} active={active} loading={found.loading} failed={found.failed}
      more={found.more} onPick={(entry) => void pick(entry)} onActive={(index) => set({ active: index })}/>;
  }

  /** The panel, in the SDK's popup: the workspace's own list of people. */
  function Panel() {
    const t = useT();
    const id = useId();
    const shown = useSyncExternalStore(subscribe, () => state);
    if (!shown.asking) return null;
    const { search } = shown.asking.query;
    const setting = shown.setting;
    const Icon = setting?.quiet ? BellOff : Bell;
    // The SDK's outside-click handler otherwise returns focus from the draft to its host editor after a mouse pick.
    return <div className="pp-popup office-mention-panel" data-testid="office-mention-panel" onClick={(event) => event.stopPropagation()}>
      <Candidates key={search} search={search} active={shown.active}/>
      <button type="button" role="switch" className="office-mention-quiet" aria-checked={setting?.quiet ?? false}
        aria-labelledby={`${id}-quiet`} aria-describedby={`${id}-hint`} aria-keyshortcuts="Alt+M" disabled={!setting || setting.saving}
        onMouseDown={(event) => event.preventDefault()} onClick={() => void preference.toggle()}>
        <Icon size={20} aria-hidden/>
        <span><span id={`${id}-quiet`}>{t("office.mention.quiet")}</span>
          <span id={`${id}-hint`} role={setting?.failed ? "alert" : undefined}>{t(setting?.failed ? "office.mention.quietError" : "office.mention.quietHint")}</span></span>
      </button>
    </div>;
  }
  const registered = api.registerComponent(PANEL, Panel);

  /* ---- comments, whose mentions are made when they are sent ---- */
  const comments = commentMentionField(injector, file, () => { showNotice(); window.setTimeout(mentionMade, 100); });

  const stopCards = watchMentionCards(injector, file.id, (unit, range) => host.isCommentEditor(unit) ? comments.personOf(range) : undefined);

  /* ---- what is typed, wherever the person types it ---- */
  const shapeEditorForHost = host.isShapeEditor ?? isShapeEditor;
  const takes = (unitId: string) => host.isCommentEditor(unitId) || (host.kind === "doc" && unitId === file.id) || (host.kind === "sheet" && SHEET_EDITORS.has(unitId));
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
      forgetDismissed(params.unitId);
      const shape = host.shapes && shapeEditorForHost(params.unitId);
      if (shape) shapeEditor = params.unitId;
      if (shape || takes(params.unitId)) later(params.unitId);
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
  async function takeOutOfCells(mentionId: string) {
    const workbook = instances.getUnit<Workbook>(file.id);
    for (const sheet of workbook?.getSheets() ?? []) {
      const cells: { row: number; column: number; cell: ICellData }[] = [];
      sheet.getCellMatrix().forValue((row, column, cell) => {
        if (cell?.p?.body && mentionSpans(cell.p.body, mentionId).length) cells.push({ row, column, cell });
      });
      for (const { row, column, cell } of cells) {
        let body = cell.p!.body!;
        for (const span of mentionSpans(body, mentionId)) body = withoutSpan(body, span.start, span.end);
        await commands.executeCommand("sheet.command.set-range-values", {
          unitId: file.id, subUnitId: sheet.getSheetId(),
          range: { startRow: row, endRow: row, startColumn: column, endColumn: column },
          value: { p: { ...cell.p, body } },
        });
      }
    }
  }
  async function takeOut(mentions: PendingMention[]) {
    for (const mention of mentions) {
      const anchor = officeMentionAnchorOf(mention.anchor);
      if (!anchor || anchor.unit !== file.id || mention.resource?.id !== file.id) continue;
      if (anchor.place === "comment") { await comments.takeOut(anchor.mentionId, mention.person.id); continue; }
      // Every copy of it, wherever it stands now and whatever text it was picked in: one pasted or moved keeps its id.
      if (host.kind === "doc") {
        const unit = instances.getUnit<DocumentDataModel>(file.id);
        const segments = ["", ...Object.keys(unit?.getSnapshot().headers ?? {}), ...Object.keys(unit?.getSnapshot().footers ?? {})];
        for (const segmentId of segments) await takeOutOfText(file.id, segmentId, anchor.mentionId);
      } else if (host.kind === "sheet") await takeOutOfCells(anchor.mentionId);
      if (shapeEditor) await takeOutOfText(shapeEditor, "", anchor.mentionId);
      for (const shape of host.shapes?.() ?? []) {
        const data = shape.data();
        let body = data?.body;
        const spans = mentionSpans(body, anchor.mentionId);
        if (!data || !body || !spans.length) continue;
        for (const span of spans) body = withoutSpan(body, span.start, span.end);
        shape.write({ ...data, body });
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
  // Base's native field picker does not open the text editor. Listen for its committed assignments too.
  if (host.kind === "base") showNotice();
  else void callCapability<PendingMentions>(mentionHoldCapabilities.pending)
    .then((answer) => { if (answer.mentions.some((mention) => mention.resource?.id === file.id)) showNotice(); })
    .catch(() => { /* Without the notifications module nothing is held, and there is nothing to show. */ });

  return () => {
    window.clearTimeout(pending);
    for (const key of keys) key.dispose();
    typing.dispose();
    stopCards();
    preference.stop();
    access.stop();
    comments.stop();
    close();
    registered.dispose();
    stopped = true;
    const kept = root, place = holder;
    root = undefined;
    queueMicrotask(() => { kept?.unmount(); place?.remove(); });
  };
}
