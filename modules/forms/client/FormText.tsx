import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { Bold, Italic, Link, List, ListOrdered, RemoveFormatting, Underline } from "@open-workspace/client-core/ui/icons";
import { isSafeHttpUrl, type FormFormat, type FormRun } from "@open-workspace/forms-contracts";

function inline(text: string, runs: FormRun[] = []) {
  let start = 0;
  const content: ReactNode[] = [];
  for (const run of runs) {
    let part: ReactNode = text.slice(start, run.end);
    if (run.bold) part = <b>{part}</b>;
    if (run.italic) part = <i>{part}</i>;
    if (run.underline) part = <u>{part}</u>;
    if (run.link && isSafeHttpUrl(run.link)) part = <a href={run.link} target="_blank" rel="noreferrer">{part}</a>;
    content.push(<span key={start}>{part}</span>);
    start = run.end;
  }
  if (start < text.length) content.push(text.slice(start));
  return content;
}

export function FormText({ text, format }: { text: string; format?: FormFormat }) {
  const lines = text.split("\n");
  const content: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const tag = format?.[i]?.list;
    if (tag === "ol" || tag === "ul") {
      const items: ReactNode[] = [];
      do {
        items.push(<li key={i}>{inline(lines[i], format?.[i]?.runs)}</li>);
        i++;
      } while (i < lines.length && format?.[i]?.list === tag);
      const ListTag = tag;
      content.push(<ListTag key={i - 1}>{items}</ListTag>);
      i--;
    } else {
      if (i && !format?.[i - 1]?.list) content.push(<br key={i} />);
      content.push(inline(lines[i], format?.[i]?.runs));
    }
  }
  return <>{content}</>;
}

// Keep the browser's undo stack and selection. Only the supported marks leave the editable DOM.
function readText(root: HTMLElement, lists: boolean) {
  const lines = [""];
  const format: FormFormat = [{ runs: [] }];
  let formatted = false;
  let afterBlock = false;
  const newline = () => {
    lines.push("");
    format.push({ runs: [] });
    afterBlock = false;
  };
  function visit(node: Node, marks: Omit<FormRun, "end">) {
    if (node.nodeType === Node.TEXT_NODE) {
      const parts = (node.textContent ?? "").replaceAll("\u00a0", " ").split("\n");
      parts.forEach((part, i) => {
        if (afterBlock || i) newline();
        if (!part) return;
        lines[lines.length - 1] += part;
        format.at(-1)!.runs.push({ ...marks, end: lines.at(-1)!.length });
        if (Object.keys(marks).length) formatted = true;
      });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (tag === "BR") {
      if (node.nextSibling) newline();
      return;
    }
    const block = ["DIV", "P", "LI"].includes(tag);
    if (block && (afterBlock || lines.at(-1))) newline();
    if (lists && tag === "LI") {
      format.at(-1)!.list = node.parentElement?.tagName === "OL" ? "ol" : "ul";
      formatted = true;
    }
    const next = { ...marks };
    if (tag === "B" || tag === "STRONG" || Number(node.style.fontWeight) >= 600) next.bold = true;
    if (tag === "I" || tag === "EM" || node.style.fontStyle === "italic") next.italic = true;
    if (tag === "U" || node.style.textDecoration.includes("underline")) next.underline = true;
    if (node instanceof HTMLAnchorElement && isSafeHttpUrl(node.getAttribute("href") ?? "")) next.link = node.href;
    node.childNodes.forEach((child) => visit(child, next));
    if (block) afterBlock = true;
  }
  root.childNodes.forEach((node) => visit(node, {}));
  return { text: lines.join("\n"), format: formatted ? format : undefined };
}

interface TextFieldProps {
  className: string;
  label: string;
  placeholder?: string;
  value: string;
  format?: FormFormat;
  disabled: boolean;
  onChange: (text: string, format?: FormFormat) => void;
}

export function TextField({ className, label, placeholder, value, format, disabled, onChange }: TextFieldProps) {
  const t = useT();
  const editor = useRef<HTMLDivElement>(null);
  const range = useRef<Range | null>(null);
  const pressedOutside = useRef(false);
  const [focused, setFocused] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [active, setActive] = useState<string[]>([]);
  const lists = className === "fm-clean-desc";
  // React must leave the children alone while the user types, including during IME composition and autosave.
  const [initial, setInitial] = useState(() => ({ revision: 0, content: <FormText text={value} format={format} /> }));
  const lastInput = useRef(value);
  useLayoutEffect(() => {
    // For example, saving a blank form title restores its previous name.
    if (focused || value === lastInput.current) return;
    lastInput.current = value;
    // The browser may have removed any of the original children. Replace the whole editing host.
    setInitial((previous) => ({ revision: previous.revision + 1, content: <FormText text={value} format={format} /> }));
  }, [focused, value, format]);
  const tools = [
    ["bold", Bold, t("forms.format.bold")],
    ["italic", Italic, t("forms.format.italic")],
    ["underline", Underline, t("forms.format.underline")],
    ["createLink", Link, t("forms.format.link")],
    ["insertOrderedList", ListOrdered, t("forms.format.numbered")],
    ["insertUnorderedList", List, t("forms.format.bullets")],
    ["removeFormat", RemoveFormatting, t("forms.format.clear")],
  ] as const;

  useEffect(() => {
    if (!focused) return;
    const remember = () => {
      const selected = window.getSelection();
      if (!selected?.rangeCount || !editor.current?.contains(selected.getRangeAt(0).commonAncestorContainer)) return;
      range.current = selected.getRangeAt(0).cloneRange();
      const pressed = ["bold", "italic", "underline", "insertOrderedList", "insertUnorderedList"]
        .filter((command) => document.queryCommandState(command));
      if (anchor()) pressed.push("createLink");
      setActive(pressed);
    };
    // Collapsing the toolbar on pointer-down moves controls below it before they receive the click.
    const pressed = (event: PointerEvent) => {
      pressedOutside.current = !editor.current?.parentElement?.contains(event.target as Node);
    };
    const released = () => {
      if (!pressedOutside.current) return;
      pressedOutside.current = false;
      window.setTimeout(() => {
        if (!editor.current?.parentElement?.contains(document.activeElement)) setFocused(false);
      }, 0);
    };
    remember();
    document.addEventListener("selectionchange", remember);
    document.addEventListener("pointerdown", pressed, true);
    document.addEventListener("pointerup", released, true);
    document.addEventListener("pointercancel", released, true);
    return () => {
      document.removeEventListener("selectionchange", remember);
      document.removeEventListener("pointerdown", pressed, true);
      document.removeEventListener("pointerup", released, true);
      document.removeEventListener("pointercancel", released, true);
    };
  }, [focused]);

  function anchor() {
    const node = range.current?.startContainer;
    return (node instanceof Element ? node : node?.parentElement)?.closest("a");
  }

  function restore() {
    const saved = range.current;
    editor.current?.focus();
    if (saved && editor.current?.contains(saved.commonAncestorContainer)) {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(saved);
    }
  }

  function command(name: string, href?: string) {
    restore();
    if (name === "createLink" && !href) {
      const link = anchor();
      if (link && range.current?.collapsed) range.current.selectNodeContents(link);
      setUrl(link?.href ?? "");
      return;
    }
    if (name === "removeFormat") {
      document.execCommand("unlink");
      for (const list of ["insertOrderedList", "insertUnorderedList"]) {
        if (document.queryCommandState(list)) document.execCommand(list);
      }
    }
    if (href && window.getSelection()?.isCollapsed) {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = href;
      document.execCommand("insertHTML", false, link.outerHTML);
    } else {
      document.execCommand(name, false, href);
    }
    setUrl(null);
  }

  return (
    <div className="fm-text-field" onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        if (!pressedOutside.current || e.relatedTarget?.closest(".fm-text-field")) setFocused(false);
      }}>
      <div key={initial.revision} ref={editor} role="textbox" aria-label={label} aria-multiline aria-readonly={disabled}
        contentEditable={!disabled} suppressContentEditableWarning className={className} data-placeholder={placeholder}
        onClick={(e) => { if ((e.target as Element).closest("a") && !disabled) e.preventDefault(); }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
            e.preventDefault();
            command("createLink");
          }
        }}
        onDrop={(e) => e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault();
          document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
        }}
        onInput={(e) => {
          const result = readText(e.currentTarget, lists);
          lastInput.current = result.text;
          onChange(result.text, result.format);
        }}>{initial.content}</div>
      {focused && !disabled && (
        <div role="toolbar" aria-label={t("forms.format.tools")} className="fm-format">
          {tools.map(([name, Icon, title]) => (!lists && name.startsWith("insert")) ? null : (
            <button key={name} type="button" title={title} aria-label={title}
              aria-pressed={name === "removeFormat" ? undefined : active.includes(name)}
              onMouseDown={(e) => e.preventDefault()} onClick={() => command(name)}>
              <Icon size={20} />
            </button>
          ))}
        </div>
      )}
      {url !== null && (
        <Dialog open title={t("forms.format.link")} closeLabel={t("forms.action.close")}
          onOpenChange={() => { setUrl(null); restore(); }}
          actions={<button type="button" className="fm-btn fm-btn-primary" disabled={!isSafeHttpUrl(url)}
            onClick={() => command("createLink", url.trim())}>{t("forms.builder.insert")}</button>}>
          <label className="fm-field">{t("forms.format.url")}
            <input className="fm-input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          {url && !isSafeHttpUrl(url) && <span role="alert">{t("forms.builder.invalidUrl")}</span>}
        </Dialog>
      )}
    </div>
  );
}
