import { createRoot, type Root } from "react-dom/client";
import { useState } from "react";
import { CustomRangeType, DOCS_COMMENT_EDITOR_UNIT_ID_KEY, ICommandService, type ICustomRange, type IDocumentBody, type Univer } from "@univerjs/core";
import { IEditorService } from "@univerjs/docs-ui";
import { IShortcutService } from "@univerjs/ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { MentionMenu, mentionQueryAt, personCard } from "@open-workspace/client-core/people";
import { errorText } from "@open-workspace/client-core/shell";
import { FILE_RESOURCE } from "@open-workspace/core/files";
import type { DirectoryEntry } from "@open-workspace/core/people";

/*
 * @ in the editors' comments (PE1, PEO-003, PEO-005, PEO-007). The Univer SDK keeps a mention in a comment as a
 * range of the comment's text that names a person by id (its MENTION custom range), sends the people mentioned with
 * the comment, and draws them; its comment box itself opens no menu on @. The workspace opens its own @ menu there,
 * from the box's text and caret as the SDK's commands change them, and writes the person picked as the SDK's own
 * mention range, so that the comment, the server and every reader see a real mention. While the menu is open the SDK's
 * shortcuts are told to let the keys pass (its `forceEscape`), so that Enter picks a person rather than breaking the
 * line, and the arrows move in the menu. Someone who cannot open the
 * file is said so before the comment is sent, with sharing it as a commenter offered (PAT-04): a mention grants
 * nothing.
 */

type Shown = { query: string; start: number; caret: number; unitId: string; at: { left: number; top: number; bottom: number } };
type Notice = { entry: DirectoryEntry; at: { left: number; top: number; bottom: number } };

/** The comment's text with `@query` from `start` to `caret` replaced by a mention of `entry`, and where the caret goes. */
export function withMention(body: IDocumentBody, start: number, caret: number, entry: Pick<DirectoryEntry, "id" | "name">): { body: IDocumentBody; caret: number } {
  const label = `@${entry.name}`;
  const inserted = `${label} `;
  const shift = inserted.length - (caret - start);
  const moved = (index: number) => index >= caret ? index + shift : index;
  const mention: ICustomRange = { rangeId: entry.id, rangeType: CustomRangeType.MENTION, startIndex: start, endIndex: start + label.length - 1, wholeEntity: true, properties: {} };
  const ranges = (body.customRanges ?? []).filter((range) => range.endIndex < start || range.startIndex >= caret)
    .map((range) => ({ ...range, startIndex: moved(range.startIndex), endIndex: moved(range.endIndex) }));
  return {
    body: {
      ...body,
      dataStream: body.dataStream.slice(0, start) + inserted + body.dataStream.slice(caret),
      paragraphs: body.paragraphs?.map((paragraph) => ({ ...paragraph, startIndex: moved(paragraph.startIndex) })),
      sectionBreaks: body.sectionBreaks?.map((section) => ({ ...section, startIndex: moved(section.startIndex) })),
      // A run of style keeps its place around the mention; what it had of the query goes with the query.
      textRuns: body.textRuns?.map((run) => ({ ...run, st: run.st >= caret ? run.st + shift : Math.min(run.st, start), ed: run.ed >= caret ? run.ed + shift : Math.min(run.ed, start) }))
        .filter((run) => run.ed > run.st),
      customRanges: [...ranges, mention].sort((left, right) => left.startIndex - right.startIndex),
    },
    caret: start + inserted.length,
  };
}

/** The people a comment's text mentions, by id: its mention ranges, and never text that only looks like one (PAT-06). */
export const mentionedIn = (body: IDocumentBody | undefined) =>
  [...new Set((body?.customRanges ?? []).filter((range) => range.rangeType === CustomRangeType.MENTION).map((range) => range.rangeId))];

function Overlay({ file, shown, notice, onPick, onClose, onDone }: {
  file: string; shown?: Shown; notice?: Notice; onPick: (entry: DirectoryEntry) => void; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const [state, setState] = useState<{ busy?: boolean; said?: string }>({});
  const share = async (entry: DirectoryEntry) => {
    setState({ busy: true });
    try {
      await callCapability("drive.access.grant", { id: file, subject: { kind: "user", id: entry.id }, role: "commenter" });
      setState({ said: t("office.mention.shared", { name: entry.name }) });
      window.setTimeout(onDone, 2500);
    } catch (error) {
      setState({ said: t("office.mention.notShared", { name: entry.name, reason: errorText(error) }) });
    }
  };
  return <>
    {shown && <MentionMenu query={shown.query} at={shown.at} captureKeys resource={{ type: FILE_RESOURCE, id: file }} onPick={onPick} onClose={onClose}/>}
    {notice && <div className="pp-notice" role="alertdialog" aria-label={t("office.mention.cannotOpenTitle")}
      style={{ left: Math.max(8, Math.min(notice.at.left, window.innerWidth - 328)), top: notice.at.bottom + 8 }}
      onMouseDown={(event) => event.preventDefault()}>
      <p>{state.said ?? t("office.mention.cannotOpen", { name: notice.entry.name })}</p>
      {!state.said && <div className="pp-notice-actions">
        <button type="button" disabled={state.busy} onClick={onDone}>{t("office.mention.dontShare")}</button>
        <button type="button" className="primary" disabled={state.busy} onClick={() => void share(notice.entry)}>{t("office.mention.shareAsCommenter")}</button>
      </div>}
      {state.said && <div className="pp-notice-actions"><button type="button" onClick={onDone}>{t("office.mention.ok")}</button></div>}
    </div>}
  </>;
}

/**
 * Opens the @ menu in the comment boxes of a file's editor, as long as the editor lives. Answers what stops it.
 */
export function watchCommentMentions(univer: Univer, file: string): () => void {
  const injector = univer.__getInjector();
  let editors: IEditorService | undefined;
  // Without the SDK's editors there is no comment box to watch.
  try { editors = injector.get(IEditorService); } catch { return () => undefined; }
  const commands = injector.get(ICommandService);
  let shortcuts: IShortcutService | undefined;
  try { shortcuts = injector.get(IShortcutService); } catch { shortcuts = undefined; }
  let escaping: { dispose(): void } | undefined;
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  let shown: Shown | undefined;
  let notice: Notice | undefined;

  const draw = () => {
    // The SDK's shortcuts let the keys pass while the menu is open, and take them again once it closes.
    if (shown && !escaping) escaping = shortcuts?.forceEscape();
    if (!shown && escaping) { escaping.dispose(); escaping = undefined; }
    render();
  };
  const render = () => root.render(<Overlay file={file} shown={shown} notice={notice} onPick={pick} onClose={close} onDone={() => { notice = undefined; draw(); }}/>);
  const close = () => { shown = undefined; draw(); };
  function look(unitId: string) {
    const editor = editors?.getEditor(unitId);
    if (!editor) return close();
    const body = editor.getDocumentData().body;
    const text = body?.dataStream ?? "";
    const caret = editor.getSelectionRanges()[0]?.startOffset ?? editor.getCursorPosition();
    const found = mentionQueryAt(text, caret);
    if (!found) return close();
    // The @ of a mention already made is its label's, not a new one being typed.
    if ((body?.customRanges ?? []).some((range) => range.rangeType === CustomRangeType.MENTION && found.start >= range.startIndex && found.start <= range.endIndex)) return close();
    const box = editor.getBoundingClientRect();
    shown = { ...found, caret, unitId, at: { left: box.left, top: box.top, bottom: box.bottom } };
    draw();
  }
  function pick(entry: DirectoryEntry) {
    const current = shown;
    const editor = current && editors?.getEditor(current.unitId);
    shown = undefined;
    if (!current || !editor) return draw();
    const data = editor.getDocumentData();
    const next = withMention(data.body ?? { dataStream: "\r\n" }, current.start, current.caret, entry);
    editor.setDocumentData({ ...data, body: next.body });
    editor.setSelectionRanges([{ startOffset: next.caret, endOffset: next.caret }], true);
    draw();
    // Before the comment is sent, whoever cannot open the file is said so (PEO-005, PAT-04).
    if (entry.kind === "person") {
      void personCard(entry.id, { type: FILE_RESOURCE, id: file }).then((card) => {
        if (card?.canOpen === false) { notice = { entry, at: current.at }; draw(); }
      });
    }
  }
  const watching = commands.onCommandExecuted((command) => {
    const unitId = (command.params as { unitId?: string } | undefined)?.unitId;
    if (typeof unitId === "string" && unitId.startsWith(DOCS_COMMENT_EDITOR_UNIT_ID_KEY)) look(unitId);
  });
  return () => {
    escaping?.dispose();
    watching.dispose();
    root.unmount();
    host.remove();
  };
}
