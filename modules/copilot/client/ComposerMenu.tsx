import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, ChevronLeft, ChevronRight, FolderKanban, FolderOpen, Layers, Paperclip, Search, X } from "@open-workspace/client-core/ui/icons";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import { rememberProject, useMatchingProjects } from "./ProjectMentions";
import type { usePromptDraft } from "./PromptDraft";
import { SkillIcon } from "./SkillChip";
import { loadSkills, useSkills } from "./skill-store";
import { SourceIcon } from "./TurnSources";
import { sourceKey, sourceName, type useTurnSources } from "./turn-sources";

type Kind = "project" | "skill" | "app";
type Item = { id: string; name: string; detail?: string; hint?: string; icon: ReactNode; checked?: boolean; disabled?: boolean; pick(): void };

interface Props {
  prompt: ReturnType<typeof usePromptDraft>;
  sources: ReturnType<typeof useTurnSources>;
  projectScope?: string;
  selectedProjects: string[];
  offerSources: boolean;
  sourceConflict?: string;
  canAttach: boolean;
  removeSources?: string;
  close(): void;
  upload(): void;
  drive(): void;
  manage(): void;
}

/** The input keeps its selection mirror while focus is in this menu. Nothing
 * is written into the draft until the person actually chooses an item. */
export function ComposerMenu(props: Props) {
  const { prompt, sources, selectedProjects, projectScope, close } = props;
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<Kind>();
  const [search, setSearch] = useState<string>();
  const filter = search?.trim().toLocaleLowerCase() ?? "";
  const projects = useMatchingProjects(kind === "project" ? filter : undefined, projectScope);
  const { skills, error } = useSkills();
  const atLimit = selectedProjects.length + sources.selected.length >= CONTEXT_MAX_RESOURCES;
  const heading = kind === "project" ? t("copilot.project.group") : kind === "skill" ? t("copilot.composer.skills") : t("copilot.composer.apps");
  const placeholder = kind === "project" ? t("copilot.project.find") : kind === "skill" ? t("copilot.composer.findSkill") : t("copilot.source.find");
  const searching = search !== undefined;
  const reset = () => { setSearch(undefined); setKind(undefined); };

  useLayoutEffect(() => {
    const menu = root.current;
    const composer = menu?.closest(".cp-composer");
    const conversation = composer?.closest(".cp-conversation");
    if (!menu || !composer || !conversation) return;
    const measure = () => {
      const room = composer.getBoundingClientRect().top - Math.max(0, conversation.getBoundingClientRect().top);
      menu.style.maxHeight = Math.max(0, room - 16) + "px";
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    observer.observe(conversation);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const menu = root.current;
    if (!menu) return;
    if (searching) menu.querySelector("input")?.focus();
    else menu.focus({ preventScroll: true });
  }, [kind, searching]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [kind, filter, projects.key]);

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    const fromInput = event.target instanceof HTMLInputElement;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[role^=menuitem]:enabled")];
    const at = buttons.findIndex(b => b === event.target);
    if (key === "Escape" || (!fromInput && key === "ArrowLeft" && kind)) {
      if (searching) setSearch(undefined);
      else if (kind) reset();
      else { close(); prompt.focus(); }
    } else if (key === "ArrowDown" || key === "ArrowUp" || (!fromInput && (key === "Home" || key === "End"))) {
      const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1
        : key === "ArrowUp" ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
      buttons[next]?.focus({ preventScroll: true });
      const item = buttons[next], container = list.current ?? root.current;
      if (container && item) {
        const bounds = container.getBoundingClientRect(), rect = item.getBoundingClientRect();
        if (rect.top < bounds.top) container.scrollTop -= bounds.top - rect.top;
        if (rect.bottom > bounds.bottom) container.scrollTop += rect.bottom - bounds.bottom;
      }
    } else if (key === "ArrowRight" && !kind && buttons[at]?.hasAttribute("aria-haspopup")) buttons[at].click();
    else if (key === "Enter" && fromInput) buttons[0]?.click();
    else if (kind && !fromInput && !event.metaKey && !event.ctrlKey && !event.altKey && key.length === 1 && key !== " ") {
      setSearch((search ?? "") + key);
      root.current?.querySelector("input")?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function insert(name: string, projectId?: string) {
    const field = prompt.field.current;
    const at = field?.selectionStart ?? prompt.text.length;
    close();
    const already = prompt.tokens.some(token => token.kind === "project"
      ? token.projectId === projectId : !projectId && prompt.text.slice(token.start, token.end).trim() === "@" + name);
    if (already) { prompt.focus(); return; }
    if (projectId) rememberProject(projectScope, projectId);
    prompt.replace(at, field?.selectionEnd ?? at, "@" + name + " ",
      projectId ? { kind: "project", projectId } : { kind: "skill" });
  }

  const items: Item[] = [];
  let loading = false, failed = false;
  if (kind === "project") {
    loading = Boolean(projects.loading);
    failed = Boolean(projects.failed);
    const titles = new Map<string, number>();
    for (const row of projects.rows) titles.set(row.title, (titles.get(row.title) ?? 0) + 1);
    for (const row of projects.rows) {
      const checked = selectedProjects.includes(row.id);
      const owner = (titles.get(row.title) ?? 0) > 1 || (filter && row.owner?.toLocaleLowerCase().includes(filter))
        ? row.owner || t(`copilot.project.${row.scope}`) : undefined;
      const status = row.state === "archived" ? t("copilot.project.archived")
        : row.state === "cancelled" ? t("copilot.project.cancelled") : undefined;
      items.push({ id: row.id, name: row.title, detail: status || owner, hint: [row.title, owner, status].filter(Boolean).join(" · "),
        icon: <FolderKanban size={18}/>, checked, disabled: !checked && atLimit, pick: () => insert(row.title, row.id) });
    }
  } else if (kind === "skill") {
    failed = Boolean(error);
    loading = !failed && !skills;
    for (const skill of skills ?? []) {
      if (!skill.active || ![skill.name, skill.slug, skill.description].some(value => value?.toLocaleLowerCase().includes(filter))) continue;
      items.push({ id: skill.id, name: skill.name, icon: <SkillIcon size={18}/>,
        checked: prompt.tokens.some(token => token.kind === "skill" && prompt.text.slice(token.start, token.end).trim() === "@" + skill.name),
        pick: () => insert(skill.name) });
    }
  } else if (kind === "app") {
    failed = Boolean(sources.catalog?.error);
    loading = !sources.catalog;
    for (const option of sources.catalog?.entries ?? []) {
      const id = sourceKey(option.selection);
      const checked = sources.chosen.has(id);
      if (selectedProjects.length && option.selection.kind === "connection") continue;
      if (!sourceName(option).toLocaleLowerCase().includes(filter) && !option.app?.includes(filter)) continue;
      items.push({ id, name: option.name, detail: option.detail, icon: <SourceIcon option={option} size={18}/>, checked,
        disabled: !checked && (atLimit || !sources.canAdd(option)), pick: () => {
          if (checked) sources.remove(option.selection);
          else sources.add(option);
          close();
          prompt.focus();
        } });
    }
  }

  function branch(key: Kind, name: string, icon: ReactNode, disabled?: string) {
    return <button type="button" className="cp-menu-item" role="menuitem" aria-haspopup="menu" disabled={!!disabled} title={disabled}
      onClick={() => setKind(key)}>{icon}<span>{name}</span><ChevronRight size={16}/></button>;
  }
  const files = props.canAttach || props.removeSources;
  return <div ref={root} className="cp-popover-menu cp-composer-menu" role="menu" aria-label={t("copilot.composer.add")}
    tabIndex={-1} onKeyDown={keys}>
    {!kind ? <>
      {files && <>
        <button type="button" role="menuitem" className="cp-menu-item" disabled={!props.canAttach} title={props.removeSources}
          onClick={() => { close(); props.upload(); }}><Paperclip size={18}/><span>{t("copilot.composer.uploadFromComputer")}</span></button>
        <button type="button" role="menuitem" className="cp-menu-item" disabled={!props.canAttach} title={props.removeSources}
          onClick={() => { close(); props.drive(); }}><FolderOpen size={18}/><span>{t("copilot.composer.addFromDrive")}</span></button>
        <hr className="cp-menu-divider"/>
      </>}
      {projects.available && branch("project", t("copilot.project.group"), <FolderKanban size={18}/>)}
      {branch("skill", t("copilot.composer.skills"), <SkillIcon size={18}/>, selectedProjects.length ? undefined : props.removeSources)}
      {props.offerSources && branch("app", t("copilot.composer.apps"), <Layers size={18}/>, props.sourceConflict)}
    </> : <>
      <div className="cp-menu-head">
        <button type="button" className="cp-menu-item" aria-label={searching ? heading : undefined}
          onClick={searching ? () => setSearch(undefined) : reset}>
          <ChevronLeft size={18}/>{!searching && <span>{heading}</span>}
        </button>
        {searching && <input type="search" aria-label={placeholder} placeholder={placeholder} value={search}
          maxLength={240} onChange={event => setSearch(event.target.value)}/>}
        <button type="button" className="cp-icon" aria-label={searching ? t("workspace.close") : placeholder}
          onClick={() => setSearch(searching ? undefined : "")}>{searching ? <X size={18}/> : <Search size={18}/>}</button>
      </div>
      <hr className="cp-menu-divider"/>
      <div className="cp-menu-choices" ref={list} role="group" aria-label={heading}
        onScroll={event => { if (kind === "project") projects.scroll(event.currentTarget); }}>
        {items.map(item => <button type="button" className="cp-menu-item" role="menuitemcheckbox" aria-checked={Boolean(item.checked)}
          key={item.id} title={item.disabled ? t("copilot.project.limit", { count: CONTEXT_MAX_RESOURCES }) : item.hint ?? [item.name, item.detail].filter(Boolean).join(" · ")}
          disabled={item.disabled} onClick={item.pick}>
          {item.icon}<span>{item.name}</span>{item.detail && <small>{item.detail}</small>}{item.checked && <Check size={16}/>}
        </button>)}
        {loading && <LoadingBar label={t("copilot.loading")}/>}
        {failed && <button className="cp-menu-item" type="button" role="menuitem"
          onClick={kind === "project" ? projects.next : kind === "skill" ? () => void loadSkills(true) : sources.refresh}>{t("workspace.tryAgain")}</button>}
        {!loading && !failed && !items.length && <div role="status">{t(kind === "project" ? "copilot.project.empty" : kind === "skill" ? "copilot.composer.noSkills" : "copilot.source.empty")}</div>}
        {kind === "app" && !filter && <button type="button" role="menuitem" className="cp-menu-item" onClick={() => { close(); props.manage(); }}>
          <Layers size={18}/><span>{t("copilot.composer.sources")}</span><ChevronRight size={16}/>
        </button>}
      </div>
    </>}
  </div>;
}
