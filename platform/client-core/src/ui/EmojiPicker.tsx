import { useT } from "../i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { composing } from "../text";
import { useSession } from "../account";
import { emojiProvider, type EmojiPickerProps } from "../emoji";
import "./emoji-picker.css";

/*
 * A small set of emoji for reactions and the composer, as Google Chat offers its frequently used ones first. The set is
 * the Unicode characters themselves, written as escapes; the system's emoji font draws them.
 */
export const emoji = [
  "\u{1F44D}", "\u{2764}\u{FE0F}", "\u{1F602}", "\u{1F389}", "\u{1F64F}", "\u{1F440}", "\u{2705}", "\u{1F525}",
  "\u{1F600}", "\u{1F60A}", "\u{1F609}", "\u{1F60D}", "\u{1F914}", "\u{1F62E}", "\u{1F622}", "\u{1F621}",
  "\u{1F44F}", "\u{1F64C}", "\u{1F44B}", "\u{1F44C}", "\u{270C}\u{FE0F}", "\u{1F4AA}", "\u{1F91D}", "\u{1F44E}",
  "\u{1F680}", "\u{2B50}", "\u{1F4A1}", "\u{1F4CC}", "\u{1F4C8}", "\u{1F4C5}", "\u{2615}", "\u{1F370}",
];

// An unavailable optional chunk must not take down the editor. Retry on the next mount.
function useComponent<T>(load: (() => Promise<T>) | undefined) {
  const [loaded, setLoaded] = useState<{ load: () => Promise<T>; component: T | null }>();
  useEffect(() => {
    if (!load) return;
    let live = true;
    void load().catch(() => null).then(component => {
      if (live) setLoaded({ load, component });
    });
    return () => { live = false; };
  }, [load]);
  if (!load) return null;
  return loaded?.load === load ? loaded.component : undefined;
}

export function EmojiPicker(props: EmojiPickerProps) {
  const session = useSession();
  const Picker = useComponent(emojiProvider(session)?.loadPicker);
  const { onClose, trigger } = props;
  // Escape can arrive before the lazy picker mounts. The loaded provider handles its own keys.
  useLayoutEffect(() => {
    if (Picker) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || composing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      trigger.current?.focus();
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [Picker, onClose, trigger]);
  if (session === undefined || Picker === undefined) return null;
  return Picker ? <Picker {...props}/> : <BasicPicker {...props}/>;
}

function PlainGlyph({ value }: { value: string }) {
  return <>{value}</>;
}

/** Use once for the whole strip of reactions, including when the catalog is disabled. */
export function useEmojiGlyph() {
  const session = useSession();
  return useComponent(emojiProvider(session)?.loadGlyph) ?? PlainGlyph;
}

function BasicPicker({ trigger, onPick, onClose }: EmojiPickerProps) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.querySelector("button")?.focus();
  }, []);
  useEffect(() => {
    const away = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) onClose();
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [onClose, trigger]);
  return <div ref={panel} className="ow-emoji-picker" role="dialog" aria-label={t("workspace.emoji")}>
    {emoji.map((each) => <button key={each} type="button" aria-label={each} onClick={() => onPick(each)}>{each}</button>)}
  </div>;
}
