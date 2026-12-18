import { Fragment, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { SkillChip } from "./SkillChip";

export interface SkillToken { start: number; end: number }
interface Draft { text: string; tokens: SkillToken[] }
interface Edit extends Draft { caret: number }

function splice(draft: Draft, start: number, end: number, value: string, skill = false): Edit {
  const before = draft.tokens.filter(token => token.end <= start);
  const after = draft.tokens.filter(token => token.start >= end);
  const caret = start + value.length, shift = caret - end;
  if (skill) before.push({ start, end: caret });
  return {
    text: draft.text.slice(0, start) + value + draft.text.slice(end),
    tokens: before.concat(after.map(token => ({ start: token.start + shift, end: token.end + shift }))),
    caret,
  };
}

// Preserve untouched chips when voice input edits the plain prompt.
function changed(draft: Draft, text: string) {
  let start = 0, tail = 0;
  while (start < draft.text.length && draft.text[start] === text[start]) start++;
  while (tail < Math.min(text.length, draft.text.length) - start && draft.text.at(-1 - tail) === text.at(-1 - tail)) tail++;
  return splice(draft, start, draft.text.length - tail, text.slice(start, text.length - tail));
}

/** The icon replaces one @ in the display. Keep selection offsets in the original prompt for editing and voice. */
function offset(root: HTMLElement, node: Node, at: number) {
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, at);
  let length = range.toString().length;
  for (const chip of root.querySelectorAll("[data-skill]")) if (range.intersectsNode(chip)) length++;
  return length;
}

function place(root: HTMLElement, caret: number) {
  root.focus();
  const selection = window.getSelection();
  for (const leaf of root.children) {
    const skill = leaf.hasAttribute("data-skill");
    const length = leaf.textContent.length + (skill ? 1 : 0);
    if (caret <= length) {
      if (skill) {
        const range = document.createRange();
        range.selectNode(leaf);
        range.collapse(!caret);
        selection?.removeAllRanges();
        selection?.addRange(range);
      } else selection?.collapse(leaf.firstChild, caret);
      break;
    }
    caret -= length;
  }
  const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : undefined;
  const box = root.getBoundingClientRect();
  if (rect?.height && rect.bottom > box.bottom) root.scrollTop += rect.bottom - box.bottom;
  else if (rect?.height && rect.top < box.top) root.scrollTop -= box.top - rect.top;
}

export function usePromptDraft(onEdit: (text: string) => void) {
  const [draft, set] = useState<Draft>({ text: "", tokens: [] });
  const [caret, setCaret] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const pending = useRef<number | undefined>(undefined);
  const undo = useRef<Edit[]>([]), redo = useRef<Edit[]>([]);
  const typing = useRef<number | undefined>(undefined);
  const focus = () => (editor.current ?? field.current)?.focus();

  function reset(text: string, tokens: SkillToken[] = []) {
    undo.current = [];
    redo.current = [];
    typing.current = undefined;
    set({ text, tokens });
    setCaret(text.length);
  }
  function fillIfEmpty(text: string) {
    // Restoring a scoped draft and receiving an app starter can happen in the same render.
    set(current => current.text ? current : { text, tokens: [] });
  }
  function apply(edit: Edit) {
    pending.current = edit.caret;
    setCaret(edit.caret);
    set(edit);
    onEdit(edit.text);
  }
  useLayoutEffect(() => {
    const at = pending.current;
    pending.current = undefined;
    if (at === undefined || !field.current) return;
    field.current.setSelectionRange(at, at);
    if (editor.current) place(editor.current, at);
    else field.current.focus();
  }, [draft]);
  function remember(at: number, next: number, insert: boolean) {
    if (!insert || typing.current !== at) {
      undo.current.push({ ...draft, caret: at });
      if (undo.current.length > 100) undo.current.shift();
    }
    typing.current = insert ? next : undefined;
    redo.current = [];
  }
  function replace(start: number, end: number, value: string, skill = false) {
    // A partial selection and a delete at either boundary must take the whole mention.
    for (const token of draft.tokens) {
      if (start > token.start && start < token.end) start = token.start;
      if (end > token.start && end < token.end) end = token.end;
    }
    const next = splice(draft, start, end, value, skill);
    if (skill || draft.tokens.length || undo.current.length || redo.current.length)
      remember(end, next.caret, start === end && value.length === 1);
    apply(next);
  }
  function history(back: boolean) {
    const from = back ? undo : redo, to = back ? redo : undo;
    const edit = from.current.pop();
    if (!edit) return false;
    to.current.push({ ...draft, caret });
    typing.current = undefined;
    apply(edit);
    return true;
  }
  function keys(event: KeyboardEvent<HTMLElement>) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "z" || key === "y") {
        if (!history(key === "z" && !event.shiftKey)) return false;
        event.preventDefault();
        return true;
      }
    }
    const input = field.current;
    if (!input || input.selectionStart !== input.selectionEnd) return false;
    const arrow = event.key === "ArrowLeft" || event.key === "ArrowRight";
    if (arrow && (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey)) return false;
    if (!arrow && event.key !== "Backspace" && event.key !== "Delete") return false;
    const back = event.key === "Backspace" || event.key === "ArrowLeft";
    const token = draft.tokens.find(slot => (back ? slot.end : slot.start) === input.selectionStart);
    if (!token) return false;
    event.preventDefault();
    // Firefox can leave the caret stuck after a non-editable chip at the start of the field.
    if (arrow) {
      const at = back ? token.start : token.end;
      input.setSelectionRange(at, at);
      setCaret(at);
      if (editor.current) place(editor.current, at);
    } else replace(token.start, token.end, "");
    return true;
  }
  function typed(input: HTMLTextAreaElement) {
    // Plain drafts keep the browser's native editing and history until a chip is inserted.
    if (undo.current.length || redo.current.length)
      remember(caret, input.selectionStart, input.value.length === draft.text.length + 1 && input.selectionStart === caret + 1);
    set({ text: input.value, tokens: [] });
    setCaret(input.selectionStart);
    onEdit(input.value);
  }
  function update(text: string, cursor?: number) {
    const edit = changed(draft, text);
    // The transcript's cursor precedes any space inserted to separate the next word.
    if (cursor !== undefined) edit.caret = cursor;
    apply(edit);
  }
  function serialize(text = draft.text) {
    // Typing or dictating directly before a chip must not turn it into an email-like string.
    // Add the boundary only when sending so it never moves the caret or enters undo history.
    const { tokens } = text === draft.text ? draft : changed(draft, text);
    let result = "", from = 0;
    for (const { start } of tokens) {
      if (start && text[start] === "@" && !/\s/.test(text[start - 1])) {
        result += text.slice(from, start) + " ";
        from = start;
      }
    }
    return result + text.slice(from);
  }
  return { ...draft, field, editor, caret, setCaret, focus, reset, fillIfEmpty, update, serialize, replace, history, keys, typed };
}

/** Keep the plain textarea as the shared voice input's selection mirror, as in the Chat composer. */
export function PromptField({ draft, label, disabled, controls, selected, onKeyDown, onPaste, onBlur }: {
  draft: ReturnType<typeof usePromptDraft>; label: string; disabled: boolean; controls?: string; selected?: string;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void; onPaste(event: ClipboardEvent<HTMLElement>): void; onBlur(): void;
}) {
  const { text, tokens, editor, field, replace, history, setCaret } = draft;
  const ime = useRef<SkillToken | undefined>(undefined);
  const [revision, reset] = useState(0);
  useLayoutEffect(() => {
    const root = editor.current;
    if (!root) return;
    function before(event: InputEvent) {
      if (event.isComposing || ime.current || !event.cancelable || !root) return;
      event.preventDefault();
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") return void history(event.inputType === "historyUndo");
      const selection = window.getSelection();
      const target = event.getTargetRanges()[0] ?? (selection?.rangeCount ? selection.getRangeAt(0) : undefined);
      if (!target) return;
      const start = offset(root, target.startContainer, target.startOffset);
      const end = offset(root, target.endContainer, target.endOffset);
      if (event.inputType.startsWith("delete")) replace(start, end, "");
      else if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") replace(start, end, "\n");
      else if (event.data !== null) replace(start, end, event.data);
    }
    root.addEventListener("beforeinput", before);
    return () => root.removeEventListener("beforeinput", before);
  }, [editor, replace, history]);
  const props = { "aria-label": label, "aria-controls": controls, "aria-activedescendant": selected, "aria-autocomplete": "list" as const, onKeyDown, onBlur };
  return <>
    {tokens.length > 0 && <div key={revision} {...props} ref={editor} className="cp-prompt-field" role="textbox" aria-multiline="true"
      aria-disabled={disabled} contentEditable={!disabled} suppressContentEditableWarning
      onSelect={event => {
        const selection = window.getSelection(), root = event.currentTarget;
        if (ime.current || !selection?.rangeCount || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return;
        const range = selection.getRangeAt(0);
        const start = offset(root, range.startContainer, range.startOffset), end = offset(root, range.endContainer, range.endOffset);
        field.current?.setSelectionRange(start, end);
        setCaret(start);
      }}
      onPaste={event => {
        onPaste(event);
        const input = field.current;
        if (!event.defaultPrevented && input) {
          event.preventDefault();
          const value = event.clipboardData.getData("text/plain");
          if (value) replace(input.selectionStart, input.selectionEnd, value);
        }
      }}
      onCompositionStart={() => {
        const input = field.current!;
        ime.current = { start: input.selectionStart, end: input.selectionEnd };
        onBlur();
      }}
      onCompositionEnd={event => {
        const range = ime.current;
        ime.current = undefined;
        // An IME can leave untracked text nodes beside the non-editable span. Commit its text only once.
        reset(value => value + 1);
        if (range) replace(range.start, range.end, event.data);
      }}>
      {tokens.map(({ start, end }, index) => {
        const from = tokens[index - 1]?.end ?? 0;
        return <Fragment key={start}>
          {start > from && <span>{text.slice(from, start)}</span>}
          <span contentEditable={false} data-skill="">
            {text[start] === " " && " "}<SkillChip mention={text.slice(start, end - 1).trimStart()}/>{" "}
          </span>
        </Fragment>;
      })}
      {tokens.at(-1)!.end < text.length && <span>{text.slice(tokens.at(-1)!.end)}</span>}
      {text.endsWith("\n") && <br/>}
    </div>}
    <textarea {...props} hidden={tokens.length > 0} ref={field} rows={1} value={text} disabled={disabled} placeholder={label}
      onChange={event => draft.typed(event.target)} onPaste={onPaste} onSelect={event => setCaret(event.currentTarget.selectionStart)}/>
  </>;
}
