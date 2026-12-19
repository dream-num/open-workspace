import type { ImageCategory, ImagePack } from "@open-workspace/chat-contracts";
import type { EmojiPickerProps } from "@open-workspace/client-core/emoji";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Search, Star, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { animatedEmoji, EmojiGlyph } from "./AnimatedEmoji";
import { EmojiUpload, useOrganizationEmoji } from "./OrganizationEmoji";
import type { EmojiGroup } from "./emoji-catalog";

import "./emoji-picker.css";

const packs = [["unicode", "chat.emoji.standard"], ["anim", "chat.emoji.animated"], ["3d", "chat.emoji.threeD"], ["org", "chat.emoji.org"]] as const;
type Pack = "unicode" | ImagePack | "org";
const imageCategories = [
  ["featured", "chat.emoji.featured", ""], ["faces", "chat.emoji.smiles", "😄"],
  ["gestures", "chat.emoji.gestures", "👋"], ["moods", "chat.emoji.moods", "🫠"], ["party", "chat.emoji.party", "🎉"],
] as const;
const pageSize = 64;
const categories = [
  ["featured", "chat.emoji.popular", ""], ["faces", "chat.emoji.faces", "😊"], ["people", "chat.emoji.people", "👋"],
  ["nature", "chat.emoji.nature", "🐻"], ["food", "chat.emoji.food", "🍔"], ["travel", "chat.emoji.travel", "🚗"],
  ["activities", "chat.emoji.activities", "⚽"], ["objects", "chat.emoji.objects", "💡"],
  ["symbols", "chat.emoji.symbols", "💜"], ["flags", "chat.emoji.flags", "🏁"],
] as const;
const popular = [
  "🙏", "😊", "🤔", "👌", "✌️", "💪", "🤝", "👎",
  "🫶", "🤩", "🫡", "📌", "📈", "📅", "☕", "🍰",
  "😅", "🥹", "🫠", "🤫", "💬", "💜", "🌈", "🌻",
];
type Catalog = typeof import("./emoji-catalog");

export function EmojiPicker({ trigger, onPick, onClose, beside, unicodeOnly = false }: EmojiPickerProps) {
  const t = useT();
  const locale = useLocale();
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [catalog, setCatalog] = useState<Catalog | null>();
  const [group, setGroup] = useState<EmojiGroup | "featured">("featured");
  const [query, setQuery] = useState("");
  const [tone, setTone] = useState("");
  const [pack, setPack] = useState<Pack>("unicode");
  const [imageGroup, setImageGroup] = useState<ImageCategory | "featured">("featured");
  const [limit, setLimit] = useState(pageSize);
  const needle = query.trim().toLowerCase();
  const { list, reload } = useOrganizationEmoji(!unicodeOnly && (pack === "org" || Boolean(needle)));
  const org = list?.items.filter(item => item.status === "approved").map(item => `:org_${item.name}:`) ?? [];
  const featured = pack === "unicode" && group === "featured" && !needle;
  const large = !needle && (pack === "3d" || pack === "anim");
  let results: string[];
  if (needle) {
    const term = needle.replaceAll(" ", "_");
    const matches = catalog?.findEmoji(group, needle) ?? [];
    results = unicodeOnly ? matches.filter(value => !value.startsWith(":")) : [...matches, ...org.filter(token => token.includes(term))];
  } else if (pack === "org") results = org;
  else if (pack !== "unicode") results = catalog?.imagePage(pack, imageGroup) ?? [];
  else results = featured ? [...animatedEmoji, ...popular] : catalog?.findEmoji(group, "") ?? [];
  useLayoutEffect(() => { setLimit(pageSize); }, [pack, group, imageGroup, query]);

  useEffect(() => {
    void import("./emoji-catalog").then(setCatalog, () => setCatalog(null));
  }, []);
  useLayoutEffect(() => {
    // The timeline scrolls and clips its children. Keep the picker in the top layer, still
    // inside the triggering message for keyboard navigation and assistive technology.
    const element = panel.current!;
    element.showPopover?.();
    const viewport = window.visualViewport;
    function position() {
      const button = trigger.current;
      if (!button) return;
      const anchor = button.getBoundingClientRect();
      const card = beside?.(button)?.getBoundingClientRect();
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const height = viewport?.height ?? window.innerHeight;
      const width = viewport?.width ?? window.innerWidth;
      element.style.maxHeight = `${height - 16}px`;
      const maxX = left + width - element.offsetWidth - 8;
      const maxY = top + height - element.offsetHeight - 8;
      const above = anchor.top - element.offsetHeight - 8;
      let x = anchor.left - 12;
      let y = above >= top + 8 ? above : anchor.bottom + 8;
      if (card && (card.left >= left + element.offsetWidth + 16 || card.right + 8 <= maxX)) {
        x = card.left >= left + element.offsetWidth + 16 ? card.left - element.offsetWidth - 8 : card.right + 8;
        y = (anchor.top + anchor.bottom - element.offsetHeight) / 2;
      }
      element.style.top = `${Math.max(top + 8, Math.min(y, maxY))}px`;
      element.style.left = `${Math.max(left + 8, Math.min(x, maxX))}px`;
    }
    position();
    if (window.matchMedia("(pointer: coarse)").matches) panel.current?.focus({ preventScroll: true });
    else search.current?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    viewport?.addEventListener("resize", position);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      viewport?.removeEventListener("resize", position);
    };
  }, [beside, trigger]);
  useEffect(() => {
    const away = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) onClose();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
    };
  }, [onClose]);

  function keyDown(event: KeyboardEvent) {
    if (composing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      trigger.current?.focus();
      return;
    }
    const buttons = grid.current!.querySelectorAll<HTMLButtonElement>(".ch-emoji-grid button");
    if (!buttons.length) return;
    const at = Array.from(buttons).indexOf(event.target as HTMLButtonElement);
    if (event.target === search.current) {
      if (event.key === "Enter") { event.preventDefault(); buttons[0].click(); }
      if (event.key === "ArrowDown") { event.preventDefault(); buttons[0].focus(); }
    } else if (at >= 0) {
      const columns = large ? 5 : 8;
      const moves: Record<string, number> = { ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 };
      if (!(event.key in moves)) return;
      event.preventDefault();
      const next = at + moves[event.key];
      if (next < 0) search.current?.focus();
      else buttons[next]?.focus();
    }
  }

  function button(glyph: string, index: number) {
    const value = catalog?.withTone(glyph, tone) ?? glyph;
    const title = catalog?.emojiName(glyph, locale) ?? value;
    return <button key={glyph} type="button" aria-label={glyph.startsWith(":") ? title : value} title={title}
      tabIndex={index === 0 ? 0 : -1} onClick={() => {
        trigger.current?.focus({ preventScroll: true });
        onPick(value);
      }}><EmojiGlyph value={value}/></button>;
  }
  const source = pack === "org" && !needle ? list : catalog;
  return <div ref={panel} popover="manual" tabIndex={-1} className="ch-emoji" role="dialog" aria-label={t("chat.emoji")} onKeyDown={keyDown}>
    <div className="ch-emoji-head">
      <label><Search size={18}/><input type="search" ref={search} aria-label={t("chat.emoji.search")} placeholder={t("chat.emoji.search")}
        value={query} onChange={(event) => setQuery(event.target.value)}/></label>
      {(pack === "unicode" || needle) && <SelectControl aria-label={t("chat.emoji.tone")} title={t("chat.emoji.tone")} value={tone} onChange={(event) => setTone(event.target.value)}>
        {(catalog?.tones ?? [""]).map((modifier) => <option key={modifier} value={modifier}>{`👋${modifier}`}</option>)}
      </SelectControl>}
      <button type="button" aria-label={t("chat.close")} onClick={() => { onClose(); trigger.current?.focus(); }}><X size={18}/></button>
    </div>
    {!unicodeOnly && <div className="ch-emoji-packs" role="group" aria-label={t("chat.emoji.categories")}>
      {packs.map(([id, label]) => <button key={id} type="button" aria-pressed={pack === id && !needle}
        onClick={() => { setPack(id); setImageGroup("featured"); setQuery(""); }}>{t(label)}</button>)}
    </div>}
    {large && <div className="ch-emoji-categories ch-emoji-topics" role="group" aria-label={t("chat.emoji.categories")}>
      {imageCategories.map(([id, label, icon]) => <button type="button" key={id} aria-label={t(label)} title={t(label)}
        aria-pressed={imageGroup === id} onClick={() => setImageGroup(id)}>
        {icon || <Star size={20}/>}
      </button>)}
    </div>}
    {pack === "unicode" && !needle && <div className="ch-emoji-categories" role="group" aria-label={t("chat.emoji.categories")}>
      {categories.map(([id, label, icon]) => <button type="button" key={id} aria-label={t(label)} title={t(label)}
        aria-pressed={group === id && !query.trim()} onClick={() => { setGroup(id); setQuery(""); }}>
        {icon || <Star size={20}/>}
      </button>)}
    </div>}
    <div className="ch-emoji-scroll" ref={grid} key={`${pack}:${group}:${imageGroup}:${query}`} onScroll={event => {
      const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
      if (scrollHeight - scrollTop - clientHeight < 100 && limit < results.length) setLimit(limit + pageSize);
    }}>
      {pack === "org" && !needle && list && <EmojiUpload list={list} reload={reload}/>}
      <div className={large ? "ch-emoji-grid ch-emoji-large" : "ch-emoji-grid"}>{results.slice(0, limit).map(button)}</div>
      {!results.length && (source === undefined ? <LoadingBar label={t("chat.loading")}/> :
        <p role="status">{t(source ? "chat.emoji.empty" : pack === "org" && !needle ? "chat.emoji.unavailablePack" : "chat.emoji.unavailable")}</p>)}
    </div>
  </div>;
}
