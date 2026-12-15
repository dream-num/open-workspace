import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Bold, Italic, Link, List, ListOrdered, RemoveFormatting, Underline } from "@open-workspace/client-core/ui/icons";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { bookingLink, type DescriptionLine, type DescriptionRun } from "@open-workspace/calendar-contracts/booking";

function runs(line: DescriptionLine) {
  return line.runs.map(({ text, bold, italic, underline, href }, i) => {
    let content: ReactNode = text;
    if (bold) content = <b>{content}</b>;
    if (italic) content = <i>{content}</i>;
    if (underline) content = <u>{content}</u>;
    return href && bookingLink(href) ? <a key={i} href={href} target="_blank" rel="noopener noreferrer">{content}</a> : <span key={i}>{content}</span>;
  });
}

export function BookingDescription({ lines }: { lines: DescriptionLine[] }) {
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.list) {
      blocks.push(<div key={i}>{line.runs.length ? runs(line) : <br/>}</div>);
      i++;
    } else {
      const start = i;
      const ListTag = line.list === "ordered" ? "ol" : "ul";
      const items: ReactNode[] = [];
      while (lines[i]?.list === line.list) {
        items.push(<li key={i}>{runs(lines[i])}</li>);
        i++;
      }
      blocks.push(<ListTag key={start}>{items}</ListTag>);
    }
  }
  return <>{blocks}</>;
}

// Keep only the editor's seven formatting operations. Never store or render user-supplied HTML.
function readLines(root: HTMLElement) {
  const lines: DescriptionLine[] = [];
  let line: DescriptionLine | undefined;
  function visit(node: Node, marks: Omit<DescriptionRun, "text">, list?: DescriptionLine["list"]) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent) {
      if (!line) { line = { runs: [] }; lines.push(line); }
      line.runs.push({ text: node.textContent, ...marks });
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (tag === "BR") {
      if (!line) lines.push({ runs: [] });
      line = undefined;
      return;
    }
    const block = ["DIV", "P", "LI"].includes(tag);
    if (block) {
      line = { runs: [], ...(tag === "LI" && list && { list }) };
      lines.push(line);
    }
    const style = { ...marks };
    if (tag === "B" || tag === "STRONG" || node.style.fontWeight === "bold") style.bold = true;
    if (tag === "I" || tag === "EM" || node.style.fontStyle === "italic") style.italic = true;
    if (tag === "U" || node.style.textDecoration.includes("underline")) style.underline = true;
    if (node instanceof HTMLAnchorElement && bookingLink(node.href)) style.href = node.href;
    for (const child of node.childNodes) visit(child, style, tag === "OL" ? "ordered" : tag === "UL" ? "bullet" : list);
    if (block) line = undefined;
  }
  for (const node of root.childNodes) visit(node, {});
  return lines;
}

const formats = ["bold", "italic", "underline", "insertOrderedList", "insertUnorderedList"] as const;

export function DescriptionEditor({ lines, text, locked, change }: {
  lines?: DescriptionLine[]; text?: string; locked: boolean; change: (lines: DescriptionLine[]) => void;
}) {
  const t = useT(), heading = useId();
  const editor = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => lines?.length ? <BookingDescription lines={lines}/> : text);
  const [link, setLink] = useState<{ range: Range; address: string; label: string }>();
  const [pressed, setPressed] = useState<string[]>([]);
  useEffect(() => {
    const track = () => {
      if (editor.current?.contains(document.getSelection()?.anchorNode ?? null)) {
        setPressed(formats.filter(command => document.queryCommandState(command)));
      }
    };
    document.addEventListener("selectionchange", track);
    return () => document.removeEventListener("selectionchange", track);
  }, []);
  const update = () => change(readLines(editor.current!));
  function command(name: string, value?: string) {
    editor.current?.focus();
    // Browser editing commands preserve the native undo history and the user's text selection.
    document.execCommand(name, false, value);
    update();
    setPressed(formats.filter(command => document.queryCommandState(command)));
  }
  function openLink() {
    editor.current?.focus();
    const selection = document.getSelection();
    if (!selection?.rangeCount || !editor.current?.contains(selection.anchorNode)) return;
    const range = selection.getRangeAt(0).cloneRange();
    const anchor = range.startContainer.parentElement?.closest("a");
    if (anchor) range.selectNodeContents(anchor);
    setLink({ range, label: range.toString(), address: anchor?.href ?? "" });
  }
  function applyLink() {
    if (!link || !bookingLink(link.address)) return;
    const { range, label, address } = link;
    setLink(undefined);
    editor.current?.focus();
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    if (range.collapsed || label !== range.toString()) {
      const text = label || address;
      command("insertText", text);
      const end = selection.getRangeAt(0);
      if (end.endOffset < text.length) return;
      end.setStart(end.endContainer, end.endOffset - text.length);
    }
    command("createLink", address);
  }
  return <div className="cs-description">
    <div role="toolbar" aria-label={t("calendar.schedule.format")} onMouseDown={event => event.preventDefault()}>
      {formats.map((name, i) => <IconButton key={name} size="sm" icon={[Bold, Italic, Underline, ListOrdered, List][i]}
        label={[t("calendar.schedule.bold"), t("calendar.schedule.italic"), t("calendar.schedule.underline"), t("calendar.schedule.numbered"), t("calendar.schedule.bullets")][i]}
        aria-pressed={pressed.includes(name)} active={pressed.includes(name)} onClick={() => command(name)}/>)}
      <IconButton size="sm" icon={Link} label={t("calendar.schedule.link")} onClick={openLink}/>
      <IconButton size="sm" icon={RemoveFormatting} label={t("calendar.schedule.clear")} onClick={() => { command("unlink"); command("removeFormat"); }}/>
    </div>
    <div ref={editor} role="textbox" aria-multiline="true" aria-label={t("calendar.addDescription")} data-placeholder={t("calendar.addDescription")}
      contentEditable={!locked} suppressContentEditableWarning onInput={update}
      onDrop={e => e.preventDefault()} onPaste={e => { e.preventDefault(); command("insertText", e.clipboardData.getData("text/plain")); }}
      onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openLink(); } }}>{initial}</div>
    {link && <Modal className="cs-option cs-wide" labelledBy={heading} onClose={() => setLink(undefined)}>
      <div onKeyDown={e => { if (e.key === "Enter" && e.target instanceof HTMLInputElement) { e.preventDefault(); applyLink(); } }}>
        <h2 id={heading}>{t("calendar.schedule.link")}</h2>
        <TextField aria-label={t("calendar.schedule.linkText")} placeholder={t("calendar.schedule.linkText")} maxLength={8000}
          value={link.label} onChange={e => setLink({ ...link, label: e.target.value })}/>
        <TextField aria-label={t("calendar.schedule.address")} placeholder={t("calendar.schedule.address")} maxLength={2048}
          value={link.address} onChange={e => setLink({ ...link, address: e.target.value.trim() })}/>
        <div className="dialog-actions"><Button onClick={() => setLink(undefined)}>{t("calendar.cancel")}</Button>
          <Button disabled={!bookingLink(link.address)} onClick={applyLink}>{t("calendar.schedule.apply")}</Button></div>
      </div>
    </Modal>}
  </div>;
}
