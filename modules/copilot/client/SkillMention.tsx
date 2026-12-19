import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { PROJECT_RESOURCE_TYPE } from "@open-workspace/core/projects";
import { ProjectChip, rememberProject, useMatchingProjects } from "./ProjectMentions";
import { references } from "./project-references";
import { ChevronLeft, ChevronRight, FolderKanban, Workflow } from "@open-workspace/client-core/ui/icons";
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
  while (at > 0 && !/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(before[at - 1])) at = before.lastIndexOf("@", at - 1);
  if (at < 0) return undefined;
  const typed = before.slice(at + 1);
  if (typed.length > 40 || /\n/.test(typed)) return undefined;
  return { at, typed };
}

type MentionOption = { id: string; name: string; detail?: string; source?: SourceOption; flow?: boolean; projectId?: string; preview?: string; action?(): void };
type Group = { label: string; options: MentionOption[]; start: number };
const appOrder = ["drive", "calendar", "mail", "chat"];
function rank(source: SourceOption) {
  const at = appOrder.indexOf(source.app ?? "");
  return at < 0 ? appOrder.length : at;
}

export function useSkillMention(draft: ReturnType<typeof usePromptDraft>, sources?: {
  projectScope?: string; onlySources: boolean; options: SourceOption[]; add(option: SourceOption): void;
}) {
  const t = useT();
  const id = useId();
  const modelsConfigured = useModelsConfigured();
  const { skills } = useSkills();
  const [highlighted, highlight] = useState<string>();
  const [closed, setClosed] = useState<string>();
  const [projectAt, setProjectAt] = useState<number>();
  useEffect(() => { if (modelsConfigured) void loadSkills(true); }, [modelsConfigured]);
  const { text, caret } = draft;
  const found = closed === text ? undefined : mentionAt(text, caret);
  const open = found && !draft.tokens.some(token => token.start <= found.at && found.at < token.end);
  const typed = found?.typed.toLocaleLowerCase() ?? "";
  const projectsOnly = Boolean(open && projectAt === found.at);
  const { choices } = useManualFlows(Boolean(modelsConfigured && open && !sources?.onlySources && !projectsOnly));
  const projectRows = useMatchingProjects(open ? found.typed : undefined, sources?.projectScope, !projectsOnly && !typed);
  const groups: Group[] = [];
  const options: MentionOption[] = [];
  function group(label: string, items: MentionOption[]) {
    if (!items.length) return;
    groups.push({ label, options: items, start: options.length });
    options.push(...items);
  }
  if (open && !projectsOnly && !sources?.onlySources) {
    const matching = (skills ?? []).filter(skill => skill.active && (skill.name.toLocaleLowerCase().startsWith(typed) || skill.slug.startsWith(typed) || skill.name.toLocaleLowerCase().includes(` ${typed}`)));
    group(t("copilot.skills.title"), matching.slice(0, 8).map(skill => ({ id: skill.id, name: skill.name, detail: skill.description })));
    const flows = (choices ?? []).filter(item => item.name.toLocaleLowerCase().includes(typed));
    group(t("copilot.rule.agentAppAutomation"), flows.slice(0, 8).map(flow => ({ id: `flow:${flow.id}`, name: flow.name, detail: t("copilot.skills.manualFlow"), flow: true })));
  }
  if (open && projectRows.available) {
    const projects: MentionOption[] = projectRows.rows.map(project => {
      const scope = t(`copilot.project.${project.scope}`);
      const state = t(project.state === "archived" ? "copilot.project.archived"
        : project.state === "cancelled" ? "copilot.project.cancelled" : "copilot.project.active");
      return {
        projectId: project.id, id: "project:" + project.id, name: project.title,
        detail: [project.owner, scope, state].filter(Boolean).join(" · "),
        preview: projectRows.preview ? (project.state === "archived" ? state : scope) : undefined,
      };
    });
    if (projectRows.more && projectRows.preview)
      projects.push({ action: () => setProjectAt(found.at), id: "projects-all", name: t("copilot.project.all") });
    if (projectRows.failed)
      projects.push({ action: projectRows.next, id: "projects-retry", name: t("workspace.tryAgain") });
    group(t("copilot.project.group"), projects);
  }
  if (open && !projectsOnly) {
    // The full source picker still offers a workspace-wide project search. Here
    // each project is a specific inline reference, distinct from a search app.
    const matches = (sources?.options ?? []).filter(item =>
      !(projectRows.available && item.selection.kind === "workspace" && item.selection.type === PROJECT_RESOURCE_TYPE) &&
      (sourceName(item).toLocaleLowerCase().includes(typed) || item.app?.includes(typed) ||
        (item.app === "drive" && t("copilot.source.driveAlias").toLocaleLowerCase().includes(typed))));
    matches.sort((a, b) => rank(a) - rank(b));
    for (const kind of ["workspace", "connection"] as const) {
      group(t(kind === "workspace" ? "workspace.apps" : "copilot.source.connections"),
        matches.filter(item => item.selection.kind === kind).map(source => ({ id: sourceKey(source.selection), name: source.name, detail: source.detail, source })));
    }
  }
  // Async project or source results can shift rows under the keyboard selection.
  const index = Math.max(0, options.findIndex(option => option.id === highlighted));
  useEffect(() => highlight(undefined), [typed, found?.at, projectsOnly]);
  useEffect(() => { setClosed(undefined); }, [text]);
  useEffect(() => {
    if (!open || !projectRows.available || found.at !== projectAt) setProjectAt(undefined);
  }, [open, projectRows.available, found?.at, projectAt]);
  const close = () => { setClosed(text); setProjectAt(undefined); highlight(undefined); };
  const pick = (option: MentionOption) => {
    if (!found) return;
    highlight(undefined);
    if (option.action) return option.action();
    setProjectAt(undefined);
    if (option.source) {
      sources?.add(option.source);
      draft.replace(found.at, caret, "");
      return;
    }
    const value = `@${option.name} `;
    if (option.projectId) {
      rememberProject(sources?.projectScope, option.projectId);
      draft.replace(found.at, caret, value, { kind: "project", projectId: option.projectId });
    } else draft.replace(found.at, caret, value, option.flow ? undefined : { kind: "skill" });
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (!open) return false;
    if (event.key === "Escape") {
      if (projectsOnly) setProjectAt(undefined);
      else close();
    } else if (options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      highlight(options[(index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length].id);
    } else if (options.length && (event.key === "Enter" || event.key === "Tab")) pick(options[index]);
    else if (event.key !== "Enter" || event.shiftKey || !(projectsOnly || projectRows.loading)) return false;
    // A complete skill invocation pasted with its arguments is already a prompt.
    // A pending project search must not consume the submit keystroke.
    else if (!projectsOnly && !sources?.onlySources && skills?.some(skill => skill.active &&
      (typed.startsWith(skill.name.toLocaleLowerCase() + " ") || typed.startsWith(skill.slug + " ")))) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const status = !projectsOnly || projectRows.rows.length ? undefined : projectRows.loading ? t("copilot.loading")
    : t(projectRows.failed ? "copilot.project.failed" : "copilot.project.empty");
  return { groups, options, active: index, id, pick, keys, close, status, projectsOnly,
    canPickProject: projectRows.available, scroll: projectRows.scroll, showAll: () => setProjectAt(undefined) };
}

export function SkillMenu({ mention }: { mention: ReturnType<typeof useSkillMention> }) {
  const t = useT();
  const menu = useRef<HTMLDivElement>(null);
  const { id, options, active, status } = mention;
  const visible = options.length > 0 || !!status;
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
  }, [visible]);
  useLayoutEffect(() => {
    const list = document.getElementById(id), item = document.getElementById(`${id}-${active}`);
    if (!list || !item) return;
    // Keep keyboard navigation inside the menu. scrollIntoView also scrolls the surrounding conversation.
    if (!active) list.scrollTop = 0;
    else if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }, [id, active, options.length]);
  if (!visible) return null;
  const label = mention.projectsOnly || options.every(item => item.projectId || item.action) ? "copilot.project.group"
    : options.some(item => item.projectId) ? "copilot.project.mentions"
    : options.some(item => item.flow) ? "copilot.skills.studioMentions" : options.some(item => item.source) ? "copilot.source.mentions" : "copilot.skills.mention";
  return <div ref={menu} className="cp-mention" onMouseDown={event => event.preventDefault()}>
    {mention.projectsOnly && <button type="button" className="cp-mention-back" onClick={mention.showAll}>
      <ChevronLeft size={16}/>{t("copilot.project.back")}
    </button>}
    <div id={id} role="listbox" aria-label={t(label)} onScroll={event => mention.scroll(event.currentTarget)}>
      {status && <div className="cp-mention-status" role="status">{status}</div>}
      {mention.groups.map(group => <div key={group.label} role="group" aria-label={group.label}>
        {!mention.projectsOnly && <div className="cp-mention-label" aria-hidden>{group.label}</div>}
        {group.options.map((option, i) => <div key={option.id} id={`${id}-${group.start + i}`} role="option"
          className={option.projectId ? "cp-mention-project" : option.action ? "cp-mention-action" : undefined}
          aria-selected={group.start + i === active} onClick={() => mention.pick(option)}>
          {option.action ? <ChevronRight size={20}/>
            : option.projectId ? <FolderKanban size={20} aria-hidden/> : option.source ? <SourceIcon option={option.source}/>
            : option.flow ? <Workflow size={20}/> : <SkillIcon size={20}/>}
          <div className={option.preview ? "cp-mention-preview" : undefined}>
            <strong title={option.name}>{option.name}</strong>
            {option.detail && <small title={option.detail}>{option.preview ?? option.detail}</small>}
          </div>
        </div>)}
      </div>)}
    </div>
  </div>;
}

/** Only highlight explicit mentions the server actually applied, including when reopening a conversation. */
export function PromptText({ run }: { run: RunView }) {
  const t = useT();
  const projects = references(run.sourceSelection?.filter(item => item.kind === "project") ?? []);
  const names = run.skills?.filter(skill => skill.how === "named").map(skill => `@${skill.name}`).sort((a, b) => b.length - a.length);
  if (!projects.length && !names?.length) return run.prompt;
  const parts: ReactNode[] = [];
  let from = 0;
  // Bound project spans take precedence over skill names, including identical names.
  function appendUntil(end: number) {
    const base = from;
    if (names?.length) for (const match of run.prompt.slice(from, end).matchAll(/(?<!\S)@/g)) {
      const index = base + match.index;
      if (index < from) continue;
      const name = names.find(item => index + item.length <= end && run.prompt.startsWith(item, index) &&
        !/[\p{L}\p{N}_]/u.test(run.prompt[index + item.length] ?? ""));
      if (!name) continue;
      parts.push(run.prompt.slice(from, index), <SkillChip key={index} mention={name}/>);
      from = index + name.length;
    }
    parts.push(run.prompt.slice(from, end));
  }
  for (const { start, end, projectId } of projects) {
    if (start < from || end > run.prompt.length) continue;
    appendUntil(start);
    const citation = run.sourceCitations?.find(c => c.kind === "project" && c.projectId === projectId);
    if (citation) parts.push(<ProjectChip key={start} href={"#/projects/p/" + encodeURIComponent(projectId)} mention={run.prompt.slice(start, end)}/>);
    else parts.push(<span key={start}>{t("copilot.project.unavailable")}</span>);
    from = end;
  }
  appendUntil(run.prompt.length);
  return <>{parts}</>;
}

/** The skills a run was given, named under its answer. */
export function UsedSkills({ run }: { run: RunView }) {
  const t = useT();
  if (!run.skills?.length) return null;
  return <p className="cp-used-skills" role="note">{t("copilot.skills.used", { names: run.skills.map((skill) => skill.name).join(", "), count: run.skills.length })}</p>;
}
