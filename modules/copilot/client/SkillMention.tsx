import { useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { SkillView } from "@open-workspace/core/skills";
import type { RunView } from "@open-workspace/copilot-contracts";
import { loadSkills, useSkills } from "./skill-store";

/*
 * Skills in the composer (WA6, WSA-006): typing @ offers the person's skills that are used now, and choosing one puts
 * "@" and its name into the prompt, which the server reads as naming it. A skill that is off is not offered. Under an
 * answer, the skills the run was given are named.
 */

/** The @ and the letters typed after it, just before the caret, when the caret is in one. */
function mentionAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return undefined;
  const typed = before.slice(at + 1);
  if (typed.length > 40 || /\n/.test(typed)) return undefined;
  return { at, typed };
}

export function useSkillMention(draft: string, field: RefObject<HTMLTextAreaElement | null>) {
  const { skills } = useSkills();
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState<string>();
  useEffect(() => { void loadSkills(true); }, []);
  useEffect(() => { setCaret(field.current?.selectionStart ?? draft.length); }, [draft, field]);
  const found = mentionAt(draft, caret);
  const typed = found?.typed.toLocaleLowerCase() ?? "";
  const options: SkillView[] = found && closed !== draft
    ? (skills ?? []).filter((skill) => skill.active && (skill.name.toLocaleLowerCase().startsWith(typed) || skill.slug.startsWith(typed) || skill.name.toLocaleLowerCase().includes(` ${typed}`))).slice(0, 8)
    : [];
  useEffect(() => setActive(0), [typed]);
  const pick = (skill: SkillView) => {
    if (!found) return draft;
    const next = `${draft.slice(0, found.at)}@${skill.name} ${draft.slice(caret)}`;
    const place = found.at + skill.name.length + 2;
    requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(place, place); setCaret(place); });
    return next;
  };
  /** Moves through the offer and takes from it; answers the new text when a skill was taken. */
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>): string | undefined | false => {
    if (!options.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((active + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
      return undefined;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.nativeEvent.isComposing) { event.preventDefault(); return pick(options[active]); }
    if (event.key === "Escape") { event.preventDefault(); setClosed(draft); return undefined; }
    return false;
  };
  return { options, active, pick, keys, follow: () => setCaret(field.current?.selectionStart ?? draft.length) };
}

export function SkillMenu({ mention, onPick }: { mention: ReturnType<typeof useSkillMention>; onPick(text: string): void }) {
  const t = useT();
  if (!mention.options.length) return null;
  return <ul className="cp-mention" role="listbox" aria-label={t("copilot.skills.mention")}>
    {mention.options.map((skill, index) => <li key={skill.id} role="option" aria-selected={index === mention.active}
      onMouseDown={(event) => { event.preventDefault(); onPick(mention.pick(skill)); }}>
      <strong>{skill.name}</strong><span>{skill.description}</span>
    </li>)}
  </ul>;
}

/** The skills a run was given, named under its answer. */
export function UsedSkills({ run }: { run: RunView }) {
  const t = useT();
  if (!run.skills?.length) return null;
  return <p className="cp-used-skills" role="note">{t("copilot.skills.used", { names: run.skills.map((skill) => skill.name).join(", "), count: run.skills.length })}</p>;
}
