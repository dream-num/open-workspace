import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { sourceKey, sourceName, type SourceOption } from "./turn-sources";
import type { RunView } from "@open-workspace/copilot-contracts";
import { loadSkills, useSkills } from "./skill-store";
import { useManualFlows } from "./SkillFlows";

/*
 * Skills in the composer (WA6, WSA-006): typing @ offers the person's skills that are used now, and choosing one puts
 * "@" and its name into the prompt, which the server reads as naming it. A skill that is off is not offered. Under an
 * answer, the skills the run was given are named.
 */

/** The @ and the letters typed after it, just before the caret, when the caret is in one. */
function mentionAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  let at = before.lastIndexOf("@");
  while (at > 0 && !/\s/.test(before[at - 1])) at = before.lastIndexOf("@", at - 1);
  if (at < 0) return undefined;
  const typed = before.slice(at + 1);
  if (typed.length > 40 || /\n/.test(typed)) return undefined;
  return { at, typed };
}

type MentionOption = { id: string; name: string; detail: string; source?: SourceOption; flow?: boolean };

export function useSkillMention(draft: string, field: RefObject<HTMLTextAreaElement | null>, sources?: {
  onlySources: boolean; options: SourceOption[]; add(option: SourceOption): void;
}) {
  const t = useT();
  const id = useId();
  const modelsConfigured = useModelsConfigured();
  const { skills } = useSkills();
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState<string>();
  const pendingCaret = useRef<{ text: string; place: number } | null>(null);
  useEffect(() => { if (modelsConfigured) void loadSkills(true); }, [modelsConfigured]);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (pending && draft === pending.text && field.current && field.current.value === pending.text) {
      pendingCaret.current = null;
      field.current.focus();
      field.current.setSelectionRange(pending.place, pending.place);
      setCaret(pending.place);
      return;
    }
    if (pending && draft !== pending.text) pendingCaret.current = null;
    setCaret(field.current?.selectionStart ?? draft.length);
  }, [draft, field]);
  const found = mentionAt(draft, caret);
  const typed = found?.typed.toLocaleLowerCase() ?? "";
  const { choices } = useManualFlows(Boolean(modelsConfigured && found && closed !== draft && !sources?.onlySources));
  const options: MentionOption[] = [];
  if (found && closed !== draft) {
    const matching = sources?.onlySources ? [] : (skills ?? []).filter(skill => skill.active && (skill.name.toLocaleLowerCase().startsWith(typed) || skill.slug.startsWith(typed) || skill.name.toLocaleLowerCase().includes(` ${typed}`)));
    for (const skill of matching.slice(0, 8)) options.push({ id: skill.id, name: skill.name, detail: skill.description ?? "" });
    for (const flow of (choices ?? []).filter(item => item.name.toLocaleLowerCase().includes(typed)).slice(0, 8)) {
      options.push({ id: `flow:${flow.id}`, name: flow.name, detail: t("copilot.skills.manualFlow"), flow: true });
    }
    for (const source of (sources?.options ?? []).filter(item => sourceName(item).toLocaleLowerCase().includes(typed)).slice(0, 8)) {
      options.push({ id: sourceKey(source.selection), name: source.name, detail: source.detail || t("copilot.source.workspace"), source });
    }
  }
  const index = Math.min(active, Math.max(0, options.length - 1));
  useEffect(() => setActive(0), [typed]);
  useEffect(() => {
    if (options.length) document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: "nearest" });
  }, [id, index, options.length]);
  const pick = (option: MentionOption) => {
    if (!found) return draft;
    if (option.source) sources?.add(option.source);
    const replacement = option.source ? "" : `@${option.name} `;
    const next = draft.slice(0, found.at) + replacement + draft.slice(caret);
    const place = found.at + replacement.length;
    setClosed(next);
    pendingCaret.current = { text: next, place };
    return next;
  };
  /** Moves through the offer and takes from it; answers the new text when a skill was taken. */
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>): string | undefined | false => {
    if (!options.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
      return undefined;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.nativeEvent.isComposing) { event.preventDefault(); return pick(options[index]); }
    if (event.key === "Escape") { event.preventDefault(); setClosed(draft); return undefined; }
    return false;
  };
  return { options, active: index, id, withSources: options.some(option => option.source), pick, keys, follow: () => setCaret(field.current?.selectionStart ?? draft.length) };
}

export function SkillMenu({ mention, onPick }: { mention: ReturnType<typeof useSkillMention>; onPick(text: string): void }) {
  const t = useT();
  if (!mention.options.length) return null;
  const label = mention.options.some(item => item.flow) ? "copilot.skills.studioMentions" : mention.withSources ? "copilot.source.mentions" : "copilot.skills.mention";
  return <ul id={mention.id} className="cp-mention" role="listbox" aria-label={t(label)}>
    {mention.options.map((option, index) => <li key={option.id} id={`${mention.id}-${index}`} role="option" aria-selected={index === mention.active}
      onMouseDown={event => event.preventDefault()} onClick={() => onPick(mention.pick(option))}>
      <strong>{option.name}</strong><span>{option.detail}</span>
    </li>)}
  </ul>;
}

/** The skills a run was given, named under its answer. */
export function UsedSkills({ run }: { run: RunView }) {
  const t = useT();
  if (!run.skills?.length) return null;
  return <p className="cp-used-skills" role="note">{t("copilot.skills.used", { names: run.skills.map((skill) => skill.name).join(", "), count: run.skills.length })}</p>;
}
