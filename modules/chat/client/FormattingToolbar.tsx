import { namedLinks, textColors, type InlineMark } from "@open-workspace/chat-contracts/text";
import { useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { Baseline, Bold, Code, FileCode, FormatQuote, Italic, Link, List, ListOrdered, Strikethrough, Underline } from "@open-workspace/client-core/ui/icons";
import { shortcutText } from "@open-workspace/client-core/ui/menu";
import { useState } from "react";
import { Dialog } from "./Dialogs";
import type { LineFormat } from "./rich-lines";

export function Formatting({ id, style, line, wrap, format, link }: {
  id: string; style: string; line?: LineFormat;
  wrap(mark: InlineMark): void; format(type: LineFormat): void; link(): void;
}) {
  const t = useT();
  const literal = line === "pre";
  function tool(label: string, Icon: typeof Bold, apply: () => void, pressed?: boolean, key?: string, disabled = literal) {
    return <button type="button" aria-label={label} aria-keyshortcuts={key ? `Control+${key} Meta+${key}` : undefined}
      title={key ? `${label} (${shortcutText("Mod+" + key)})` : label} disabled={disabled} aria-pressed={pressed} onClick={apply}>
      <Icon size={20}/>
    </button>;
  }
  return <div id={id} className="ch-format" onMouseDown={event => event.preventDefault()} role="toolbar" aria-label={t("chat.formatting")}>
    {tool(t("chat.bold"), Bold, () => wrap("*"), style.includes("*"), "B")}
    {tool(t("chat.italic"), Italic, () => wrap("_"), style.includes("_"), "I")}
    {tool(t("chat.underline"), Underline, () => wrap("U"), style.includes("U"), "U")}
    <Popover className="ch-ink" label={t("chat.textColor")} icon={<Baseline size={20}/>}>
      {Object.entries(textColors).map(([mark, color]) => <button type="button" key={mark} disabled={literal}
        aria-label={t(`chat.color.${color}`)} title={t(`chat.color.${color}`)} aria-pressed={style.includes(mark)} onClick={() => wrap(mark as InlineMark)}>
        <span data-chat-color={color}/>
      </button>)}
    </Popover>
    {tool(t("chat.strikethrough"), Strikethrough, () => wrap("~"), style.includes("~"), "Shift+X")}
    <span role="separator"/>
    {tool(t("chat.bulletedList"), List, () => format("bullet"), line === "bullet", "Shift+8")}
    {tool(t("chat.numberedList"), ListOrdered, () => format("number"), line === "number")}
    <span role="separator"/>
    {tool(t("chat.blockQuote"), FormatQuote, () => format("quote"), line === "quote")}
    {tool(t("chat.insertLink"), Link, link, undefined, "K")}
    <span role="separator"/>
    {tool(t("chat.code"), Code, () => wrap("`"), style.includes("`"))}
    {tool(t("chat.codeBlock"), FileCode, () => format("pre"), literal, undefined, false)}
  </div>;
}

export function InsertLink({ initial, onClose, onInsert }: { initial: string; onClose(): void; onInsert(url: string): void }) {
  const t = useT();
  const found = namedLinks(initial).next().value;
  const match = found?.[0] === initial ? found : undefined;
  const address = /^https?:\/\/\S+$/i.test(initial) ? initial : "";
  const [label, setLabel] = useState(match?.[1] ?? (address ? "" : initial));
  const [value, setValue] = useState(match?.[2] ?? address);
  const url = value.trim();
  const valid = /^https?:\/\/[^\s<>"`]+$/i.test(url) && URL.canParse(url) && !/[\[\]\n]/.test(label);
  return <Dialog title={t("chat.insertLink")} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      if (valid) onInsert(label.trim() ? `[${label.trim()}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})` : url);
    }}>
      <label className="ch-label">{t("chat.linkText")}
        <TextField value={label} onChange={event => setLabel(event.target.value)}/>
      </label>
      <label className="ch-label">{t("chat.webAddress")}
        <TextField autoFocus type="url" value={value} onChange={event => setValue(event.target.value)}/>
      </label>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={!valid}>{t("chat.insert")}</button>
      </div>
    </form>
  </Dialog>;
}
