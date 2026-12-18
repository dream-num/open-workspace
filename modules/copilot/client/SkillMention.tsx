import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { Workflow } from "@open-workspace/client-core/ui/icons";
import { sourceKey, sourceName, type SourceOption } from "./turn-sources";
import type { RunView } from "@open-workspace/copilot-contracts";
import { loadSkills, useSkills } from "./skill-store";
import { SkillChip, SkillIcon } from "./SkillChip";
import { useManualFlows } from "./SkillFlows";
import { SourceIcon } from "./TurnSources";
import type { usePromptDraft } from "./PromptDraft";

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

type MentionOption = { id: string; name: string; detail?: string; source?: SourceOption; flow?: boolean };
type Group = { label: string; options: MentionOption[]; start: number };
const appOrder = ["drive", "calendar", "mail", "chat"];
function rank(source: SourceOption) {
  const at = appOrder.indexOf(source.app ?? "");
  return at < 0 ? appOrder.length : at;
}

export function useSkillMention(draft: ReturnType<typeof usePromptDraft>, sources?: {
  onlySources: boolean; options: SourceOption[]; add(option: SourceOption): void;
}) {
  const t = useT();
  const id = useId();
  const modelsConfigured = useModelsConfigured();
  const { skills } = useSkills();
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState<string>();
  useEffect(() => { if (modelsConfigured) void loadSkills(true); }, [modelsConfigured]);
  const { text, caret } = draft;
  const found = closed === text ? undefined : mentionAt(text, caret);
  const open = found && !draft.tokens.some(token => token.start <= found.at && found.at < token.end);
  const typed = found?.typed.toLocaleLowerCase() ?? "";
  const { choices } = useManualFlows(Boolean(modelsConfigured && open && !sources?.onlySources));
  const groups: Group[] = [];
  const options: MentionOption[] = [];
  function group(label: string, items: MentionOption[]) {
    if (!items.length) return;
    groups.push({ label, options: items, start: options.length });
    options.push(...items);
  }
  if (open) {
    if (!sources?.onlySources) {
      const matching = (skills ?? []).filter(skill => skill.active && (skill.name.toLocaleLowerCase().startsWith(typed) || skill.slug.startsWith(typed) || skill.name.toLocaleLowerCase().includes(` ${typed}`)));
      group(t("copilot.skills.title"), matching.slice(0, 8).map(skill => ({ id: skill.id, name: skill.name, detail: skill.description })));
      const flows = (choices ?? []).filter(item => item.name.toLocaleLowerCase().includes(typed));
      group(t("copilot.rule.agentAppAutomation"), flows.slice(0, 8).map(flow => ({ id: `flow:${flow.id}`, name: flow.name, detail: t("copilot.skills.manualFlow"), flow: true })));
    }
    const matches = (sources?.options ?? []).filter(item => sourceName(item).toLocaleLowerCase().includes(typed)
      || item.app?.includes(typed) || (item.app === "drive" && t("copilot.source.driveAlias").toLocaleLowerCase().includes(typed)));
    matches.sort((a, b) => rank(a) - rank(b));
    for (const kind of ["workspace", "connection"] as const) {
      group(t(kind === "workspace" ? "workspace.apps" : "copilot.source.connections"),
        matches.filter(item => item.selection.kind === kind).map(source => ({ id: sourceKey(source.selection), name: source.name, detail: source.detail, source })));
    }
  }
  const index = Math.min(active, Math.max(0, options.length - 1));
  useEffect(() => setActive(0), [typed]);
  useEffect(() => { setClosed(undefined); }, [text]);
  const close = () => { setClosed(text); setActive(0); };
  const pick = (option: MentionOption) => {
    if (!found) return;
    if (option.source) sources?.add(option.source);
    draft.replace(found.at, caret, option.source ? "" : `@${option.name} `, !option.source && !option.flow);
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (!options.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      setActive((index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
    } else if (event.key === "Enter" || event.key === "Tab") pick(options[index]);
    else if (event.key === "Escape") close();
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  return { groups, options, active: index, id, pick, keys, close };
}

export function SkillMenu({ mention }: { mention: ReturnType<typeof useSkillMention> }) {
  const t = useT();
  const menu = useRef<HTMLDivElement>(null);
  const { id, options, active } = mention;
  useLayoutEffect(() => {
    const list = menu.current;
    const composer = list?.parentElement;
    const conversation = composer?.closest(".cp-conversation");
    if (!list || !composer || !conversation) return;
    const measure = () => {
      const room = composer.getBoundingClientRect().top - Math.max(0, conversation.getBoundingClientRect().top);
      list.style.maxHeight = `${Math.min(320, Math.max(0, room - 16))}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    observer.observe(conversation);
    return () => observer.disconnect();
  }, [Boolean(options.length)]);
  useLayoutEffect(() => {
    const list = menu.current, item = document.getElementById(`${id}-${active}`);
    if (!list || !item) return;
    // Keep keyboard navigation inside the menu. scrollIntoView also scrolls the surrounding conversation.
    if (!active) list.scrollTop = 0;
    else if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }, [id, active, options.length]);
  if (!options.length) return null;
  const label = options.some(item => item.flow) ? "copilot.skills.studioMentions" : options.some(item => item.source) ? "copilot.source.mentions" : "copilot.skills.mention";
  return <div ref={menu} id={id} className="cp-mention" role="listbox" aria-label={t(label)} onMouseDown={event => event.preventDefault()}>
    {mention.groups.map(group => <div key={group.label} role="group" aria-label={group.label}>
      <div className="cp-mention-label" aria-hidden>{group.label}</div>
      {group.options.map((option, i) => <div key={option.id} id={`${id}-${group.start + i}`} role="option" aria-selected={group.start + i === active}
        onClick={() => mention.pick(option)}>
        {option.source ? <SourceIcon option={option.source}/> : option.flow ? <Workflow size={20}/> : <SkillIcon size={20}/>}
        <div><strong title={option.name}>{option.name}</strong>{option.detail && <small title={option.detail}>{option.detail}</small>}</div>
      </div>)}
    </div>)}
  </div>;
}

/** Only highlight explicit mentions the server actually applied, including when reopening a conversation. */
export function PromptText({ run }: { run: RunView }) {
  const names = run.skills?.filter(skill => skill.how === "named").map(skill => `@${skill.name}`).sort((a, b) => b.length - a.length);
  if (!names?.length) return run.prompt;
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { index } of run.prompt.matchAll(/(?<!\S)@/g)) {
    if (index < from) continue;
    const name = names.find(item => run.prompt.startsWith(item, index) && !/[\p{L}\p{N}_]/u.test(run.prompt[index + item.length] ?? ""));
    if (!name) continue;
    parts.push(run.prompt.slice(from, index), <SkillChip key={index} mention={name}/>);
    from = index + name.length;
  }
  return <>{parts}{run.prompt.slice(from)}</>;
}

/** The skills a run was given, named under its answer. */
export function UsedSkills({ run }: { run: RunView }) {
  const t = useT();
  if (!run.skills?.length) return null;
  return <p className="cp-used-skills" role="note">{t("copilot.skills.used", { names: run.skills.map((skill) => skill.name).join(", "), count: run.skills.length })}</p>;
}
