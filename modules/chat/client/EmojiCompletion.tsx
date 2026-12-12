import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { animatedEmoji, EmojiGlyph } from "./AnimatedEmoji";
import { emojiQuery } from "./emoji-draft";
import { useOrganizationEmoji } from "./OrganizationEmoji";

type Catalog = typeof import("./emoji-catalog");

export function useEmojiCompletion(insert: (token: string, start: number, end: number) => void) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const [match, setMatch] = useState<{ start: number; query: string; index: number }>();
  const [catalog, setCatalog] = useState<Catalog>();
  const open = Boolean(match);
  const { list } = useOrganizationEmoji(Boolean(match?.query));
  useEffect(() => {
    if (open && !catalog) void import("./emoji-catalog").then(setCatalog, () => setMatch(undefined));
  }, [open, catalog]);

  const query = match?.query.toLowerCase();
  const options = useMemo(() => {
    if (query === undefined) return [];
    if (!query) return animatedEmoji.slice(0, 6);
    if (!catalog) return [];
    const custom = list?.items.filter(item => item.status === "approved" && (item.name.includes(query) || ("org_" + item.name).startsWith(query)))
      .map(item => `:org_${item.name}:`) ?? [];
    const results = catalog.findEmoji("featured", query.replaceAll("_", " "));
    const art = results.filter(value => value.startsWith(":"));
    return [...new Set([...custom, ...results.slice(0, 2), ...art, ...results])].slice(0, 6);
  }, [catalog, list, query]);
  const active = Math.min(match?.index ?? 0, options.length - 1);
  const selected = active < 0 ? undefined : `${id}-${active}`;
  useEffect(() => {
    if (selected) document.getElementById(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function close() { setMatch(undefined); }
  function suggest(value: string, caret: number) {
    const next = emojiQuery(value, caret);
    setMatch(previous => {
      if (!next) return undefined;
      return previous?.start === next.start && previous.query === next.query ? previous : { ...next, index: 0 };
    });
  }
  function choose(token: string) {
    if (match) insert(token, match.start, match.start + match.query.length + 1);
    close();
  }
  function keyDown(event: KeyboardEvent) {
    if (!match) return false;
    if (!catalog && !options.length && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      return true;
    }
    if (!options.length && event.key !== "Escape") return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      setMatch({ ...match, index: (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length });
    } else if (event.key === "Escape") close();
    else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) choose(options[active]);
    else return false;
    event.preventDefault();
    return true;
  }

  const menu = selected && <div className="ch-mentions ch-emoji-suggestions" role="listbox" id={id} aria-label={t("chat.emoji")}>
    {options.map((token, index) => <div key={token} id={`${id}-${index}`} role="option" aria-selected={index === active}
      onMouseDown={event => event.preventDefault()} onClick={() => choose(token)}>
      <span aria-hidden="true"><EmojiGlyph value={token}/></span>
      {token.startsWith(":org_") ? token.slice(5, -1) : catalog?.emojiName(token, locale) ?? token}
      {token.startsWith(":") && <small>{token}</small>}
    </div>)}
  </div>;
  return { suggest, close, keyDown, menu, selected, id };
}
