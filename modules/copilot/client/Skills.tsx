import { useEffect, useState } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import type { EmbeddedPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { BookOpen, ChevronDown, ChevronUp, Copy, Plus, UserPlus } from "@open-workspace/client-core/ui/icons";
import { readSkillFlows, writeSkillFlows } from "@open-workspace/copilot-contracts";
import { administers } from "@open-workspace/core/organization";
import { SKILL_LIMITS, skillCapabilities as ids, skillTemplateCategories, type SkillTemplate, type SkillTemplateCategory, type SkillText, type SkillView } from "@open-workspace/core/skills";
import { changeSkill, loadSkills, localizedSkillTemplate, useSkills } from "./skill-store";
import { SkillFlows } from "./SkillFlows";
import "./copilot.css";

/*
 * The person's skills (WA6, WSA-006), after Workspace Studio's Skills page (docs/ui/flows.md, "What Studio can do"):
 * a skill is made by writing it, from a template, or by describing it to the agent, which drafts it to read and
 * change; it is off until turned on; then @ and its name in Copilot applies it. A skill shared with the person is read
 * and copied; the organization's are on for everyone; an administrator publishes a skill for the organization.
 */

type Editing = { kind: "new"; text: SkillText } | { kind: "open"; id: string };

function ready(text: SkillText) {
  return text.name.trim() && text.description.trim() && readSkillFlows(text.instructions).body.trim()
    && text.instructions.length <= SKILL_LIMITS.instructions;
}

/** A skill's three parts, to write or change. */
function SkillForm({ text, onChange, disabled }: { text: SkillText; onChange(text: SkillText): void; disabled?: boolean }) {
  const t = useT();
  const { body, flows } = readSkillFlows(text.instructions);
  const remaining = SKILL_LIMITS.instructions - text.instructions.length;
  return <>
    <div className="cp-field">
      <label htmlFor="cp-skill-name">{t("copilot.skills.name")}</label>
      <input id="cp-skill-name" value={text.name} maxLength={SKILL_LIMITS.name} disabled={disabled} onChange={(event) => onChange({ ...text, name: event.target.value })}/>
    </div>
    <div className="cp-field">
      <label htmlFor="cp-skill-line">{t("copilot.skills.line")}</label>
      <input id="cp-skill-line" value={text.description} maxLength={SKILL_LIMITS.description} disabled={disabled} placeholder={t("copilot.skills.linePlaceholder")}
        onChange={(event) => onChange({ ...text, description: event.target.value })}/>
    </div>
    <div className="cp-field">
      <label htmlFor="cp-skill-instructions">{t("copilot.skills.instructions")}</label>
      <textarea id="cp-skill-instructions" rows={10} value={body} maxLength={Math.max(0, body.length + remaining)} disabled={disabled}
        onChange={(event) => onChange({ ...text, instructions: writeSkillFlows(event.target.value, flows) })}/>
      {remaining < 0 && <p className="cp-error" role="alert">{t("copilot.skills.flowLength", { count: -remaining })}</p>}
    </div>
    <SkillFlows selected={flows} disabled={disabled} onChange={(next) => onChange({ ...text, instructions: writeSkillFlows(body, next) })}/>
  </>;
}

/** One skill opened: its parts, whether it is on, and what the person may do with it. */
export function SkillEditor({ id, onClose, onOpen }: { id: string; onClose?: () => void; onOpen?: (id: string) => void }) {
  const t = useT();
  const admin = administers(useSession()?.principal?.workspace?.role);
  const [skill, setSkill] = useState<SkillView>();
  const [text, setText] = useState<SkillText>({ name: "", description: "", instructions: "" });
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [sharing, setSharing] = useState(false);
  const take = (view: SkillView) => { setSkill(view); setText({ name: view.name, description: view.description, instructions: view.instructions }); };
  useEffect(() => { void callCapability<SkillView>("copilot.skill.get", { id }).then(take, (failure: unknown) => setError(errorText(failure))); }, [id]);
  const act = async (capability: string, input: object, said: string) => {
    setError(""); setNote("");
    try { const view = await changeSkill(capability, input); take(view); setNote(said); return view; } catch (failure) { setError(errorText(failure)); return undefined; }
  };
  if (!skill) return <section className="cp-skill">{error ? <p role="status">{error}</p> : <LoadingBar label={t("copilot.loading")}/>}</section>;
  const changed = text.name !== skill.name || text.description !== skill.description || text.instructions !== skill.instructions;
  return <section className="cp-skill" aria-label={skill.name}>
    {onClose && <button type="button" className="cp-link" onClick={onClose}>{t("copilot.back")}</button>}
    <h3>{skill.name}</h3>
    <p className="cp-skill-meta">{skill.scope === "organization" ? t("copilot.skills.byOrganization") : skill.mine ? t("copilot.skills.yours") : t("copilot.skills.sharedBy", { name: skill.owner.name })}</p>
    {skill.mine && <label className="cp-skill-switch">
      <input type="checkbox" role="switch" checked={skill.state === "on"} aria-label={t("copilot.skills.turnOnNamed", { name: skill.name })}
        onChange={(event) => void act(event.target.checked ? ids.turnOn : ids.turnOff, { id: skill.id }, t(event.target.checked ? "copilot.skills.turnedOn" : "copilot.skills.turnedOff"))}/>
      {t(skill.state === "on" ? "copilot.skills.on" : "copilot.skills.off")}
    </label>}
    {skill.reason && <p className="cp-note" role="note">{skill.reason}</p>}
    {skill.active && <p className="cp-skill-how">{t("copilot.skills.howToUse", { name: skill.name })}</p>}
    <form className="cp-profile" onSubmit={(event) => { event.preventDefault(); void act(ids.update, { id: skill.id, ...text, expectedRevision: skill.revision }, t("copilot.skills.saved")); }}>
      <SkillForm text={text} onChange={setText} disabled={!skill.canEdit}/>
      {note && <p className="cp-outcome" role="status">{note}</p>}
      {error && <p className="cp-error" role="alert">{error}</p>}
      <div className="cp-profile-actions">
        {!skill.canEdit && <button type="button" className="secondary" onClick={() => void callCapability<SkillView>("copilot.skill.copy", { id: skill.id })
          .then(async (copy) => { await loadSkills(true); onOpen?.(copy.id); }, (failure: unknown) => setError(errorText(failure)))}><Copy size={16}/>{t("copilot.skills.copy")}</button>}
        {skill.scope === "personal" && skill.mine && <button type="button" className="secondary" onClick={() => setSharing(!sharing)}><UserPlus size={16}/>{t("copilot.skills.share")}</button>}
        {admin && skill.scope === "personal" && <button type="button" className="secondary" onClick={() => void act(ids.publish, { id: skill.id }, t("copilot.skills.published")).then(() => callCapability<SkillView>("copilot.skill.get", { id: skill.id }).then(take))}>
          {t("copilot.skills.publish")}</button>}
        {skill.canEdit && <button type="submit" className="primary" disabled={!changed || !ready(text)}>{t("copilot.skills.save")}</button>}
      </div>
    </form>
    {sharing && <div className="cp-skill-share">
      <PeoplePicker label={t("copilot.skills.shareWith")} placeholder={t("copilot.skills.shareWith")} kinds={["person"]}
        onPick={(person) => void act(ids.share, { id: skill.id, people: [person.id] }, t("copilot.skills.sharedWith", { name: person.name }))}/>
      <p className="cp-help">{t("copilot.skills.shareHelp")}</p>
    </div>}
  </section>;
}

function NewSkill({ start, onMade, onCancel }: { start: SkillText; onMade(view: SkillView): void; onCancel(): void }) {
  const t = useT();
  const [text, setText] = useState(start);
  const [error, setError] = useState("");
  return <form className="cp-profile cp-skill" aria-label={t("copilot.skills.newTitle")} onSubmit={(event) => {
    event.preventDefault();
    setError("");
    void changeSkill(ids.create, text).then(onMade, (failure: unknown) => setError(errorText(failure)));
  }}>
    <h3>{t("copilot.skills.newTitle")}</h3>
    <p className="cp-help">{t("copilot.skills.startsOff")}</p>
    <SkillForm text={text} onChange={setText}/>
    {error && <p className="cp-error" role="alert">{error}</p>}
    <div className="cp-profile-actions">
      <button type="button" className="secondary" onClick={onCancel}>{t("copilot.skills.cancel")}</button>
      <button type="submit" className="primary" disabled={!ready(text)}>{t("copilot.skills.create")}</button>
    </div>
  </form>;
}

/** Describing a skill to the agent, which drafts it for the person to read and change before it is made. */
function Describe({ onDrafted, onCancel }: { onDrafted(text: SkillText): void; onCancel(): void }) {
  const t = useT();
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <form className="cp-profile cp-skill" aria-label={t("copilot.skills.describe")} onSubmit={(event) => {
    event.preventDefault();
    setBusy(true); setError("");
    void callCapability<SkillText>("copilot.skill.draft", { description: words }).then(onDrafted, (failure: unknown) => setError(errorText(failure))).finally(() => setBusy(false));
  }}>
    <div className="cp-field">
      <label htmlFor="cp-skill-describe">{t("copilot.skills.describeLabel")}</label>
      <textarea id="cp-skill-describe" rows={4} value={words} maxLength={4000} placeholder={t("copilot.skills.describePlaceholder")} onChange={(event) => setWords(event.target.value)}/>
    </div>
    {busy && <p role="status">{t("copilot.skills.drafting")}</p>}
    {error && <p className="cp-error" role="alert">{error}</p>}
    <div className="cp-profile-actions">
      <button type="button" className="secondary" onClick={onCancel}>{t("copilot.skills.cancel")}</button>
      <button type="submit" className="primary" disabled={!words.trim() || busy}>{t("copilot.skills.draft")}</button>
    </div>
  </form>;
}

function Templates({ onPick, onCancel }: { onPick(text: SkillText & { template: string }): void; onCancel?(): void }) {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const [expanded, setExpanded] = useState(false);
  const [templates, setTemplates] = useState<SkillTemplate[]>();
  const [category, setCategory] = useState<"all" | SkillTemplateCategory>("all");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!modelsConfigured) return;
    void callCapability<SkillTemplate[]>("copilot.skill.template.list").then(setTemplates, (failure: unknown) => setError(errorText(failure)));
  }, [modelsConfigured]);
  const filtered = (templates ?? []).filter((entry) => category === "all" || entry.category === category || entry.source === "organization");
  const limited = !onCancel && filtered.length > 6;
  const visible = limited && !expanded ? filtered.slice(0, 6) : filtered;
  return <section className="cp-skill" aria-label={t("copilot.skills.templates")}>
    <h3>{t("copilot.skills.templates")}</h3>
    <div className="cp-category-pills" role="group" aria-label={t("copilot.skillPicker.categories")}>
      {(["all", ...skillTemplateCategories] as const).map((entry) => <button
        key={entry}
        type="button"
        className="cp-category-pill"
        aria-pressed={category === entry}
        onClick={() => { setCategory(entry); setExpanded(false); }}
      >
        {entry === "all" ? t("copilot.skillPicker.category.all") : t(`copilot.skillPicker.category.${entry}`)}
      </button>)}
    </div>
    {error && <p className="cp-error" role="alert">{error}</p>}
    <ul className="cp-skill-cards">{visible.map((template) => {
      const loc = template.source === "workspace"
        ? localizedSkillTemplate(template, locale)
        : { name: template.name, description: template.description, outcomeSummary: template.description, instructions: template.instructions };
      return <li key={template.id} className="cp-skill-card">
        <strong>{loc.name}</strong>
        <span>{loc.outcomeSummary}</span>
        <button type="button" className="cp-link" aria-label={t("copilot.skills.customizeNamed", { name: loc.name })}
          onClick={() => onPick({ name: loc.name, description: loc.description, instructions: loc.instructions, template: template.id })}>{t("copilot.skills.customize")}</button>
      </li>;
    })}</ul>
    {limited && <button type="button" className="cp-link cp-skill-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t(expanded ? "copilot.skills.viewLess" : "copilot.skills.viewMore")}
      {expanded ? <ChevronUp size={18}/> : <ChevronDown size={18}/>}
    </button>}
    {onCancel && <button type="button" className="secondary" onClick={onCancel}>{t("copilot.skills.cancel")}</button>}
  </section>;
}

const blank = { name: "", description: "", instructions: "" };

export function SkillsPage({ base, route }: EmbeddedPageProps) {
  const t = useT();
  const section = route.split("?")[0].slice(base.length + 1);
  const back = () => { window.location.hash = base; };
  const open = (id: string) => { window.location.hash = `${base}/${encodeURIComponent(id)}`; };
  return <main className="cp-skills-page">
    <div className="cp-skills-head">
      <h1>{t("copilot.skills.title")}</h1>
      {!section && <button type="button" className="primary" onClick={() => { window.location.hash = `${base}/new`; }}>
        <BookOpen size={18}/>{t("copilot.skills.create")}
      </button>}
    </div>
    {section === "new" ? <NewSkill start={blank} onMade={(view) => open(view.id)} onCancel={back}/> :
      section ? <SkillEditor key={section} id={decodeURIComponent(section)} onOpen={open} onClose={back}/> :
      <Skills onOpen={open}/>}
  </main>;
}

export function Skills({ open: first, create, onOpen }: { open?: string; create?: boolean; onOpen?: (id: string) => void } = {}) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const { skills, error } = useSkills();
  const [editing, setEditing] = useState<Editing | undefined>(first ? { kind: "open", id: first } : create ? { kind: "new", text: blank } : undefined);
  const [mode, setMode] = useState<"describe" | "templates">();
  if (!modelsConfigured) {
    return <div className="cp-skills" data-testid="skills-no-model">
      <p className="cp-note" role="status">{t("copilot.bp29.common.modelUnavailable")}</p>
    </div>;
  }
  if (editing?.kind === "open") return <SkillEditor key={editing.id} id={editing.id} onClose={() => setEditing(undefined)} onOpen={(id) => setEditing({ kind: "open", id })}/>;
  if (editing?.kind === "new") return <NewSkill start={editing.text} onMade={(view) => onOpen ? onOpen(view.id) : setEditing({ kind: "open", id: view.id })} onCancel={() => setEditing(undefined)}/>;
  if (mode === "describe") return <Describe onDrafted={(text) => { setMode(undefined); setEditing({ kind: "new", text }); }} onCancel={() => setMode(undefined)}/>;
  const templates = <Templates onPick={({ name, description, instructions }) => {
    setMode(undefined);
    setEditing({ kind: "new", text: { name, description, instructions } });
  }} onCancel={onOpen ? undefined : () => setMode(undefined)}/>;
  if (mode === "templates") return templates;
  const groups = [
    { key: "yours", skills: (skills ?? []).filter((skill) => skill.scope === "personal" && skill.mine) },
    { key: "organization", skills: (skills ?? []).filter((skill) => skill.scope === "organization") },
    { key: "shared", skills: (skills ?? []).filter((skill) => skill.scope === "personal" && !skill.mine) },
  ];
  return <div className="cp-skills">
    <p className="cp-intro">{t("copilot.skills.intro")}</p>
    <div className="cp-skills-new" role="group" aria-label={t("copilot.skills.newTitle")}>
      {!onOpen && <>
        <button type="button" className="secondary" onClick={() => setEditing({ kind: "new", text: blank })}><Plus size={16}/>{t("copilot.skills.write")}</button>
        <button type="button" className="secondary" onClick={() => setMode("templates")}><BookOpen size={16}/>{t("copilot.skills.fromTemplate")}</button>
      </>}
      <button type="button" className="secondary" onClick={() => setMode("describe")}><AgentEntryMark size={18}/>{t("copilot.skills.describe")}</button>
    </div>
    {error && <p className="cp-error" role="alert">{error}</p>}
    {!onOpen && skills && !skills.length && <p className="cp-help">{t("copilot.skills.none")}</p>}
    {groups.filter((group) => group.skills.length).map((group) => <section key={group.key} aria-label={t(`copilot.skills.group.${group.key}`)}>
      <h3 className="cp-skills-heading">{t(`copilot.skills.group.${group.key}`)}</h3>
      <ul className="cp-skill-list">{group.skills.map((skill) => <li key={skill.id} data-state={skill.state}>
        <button type="button" className="cp-skill-open" onClick={() => onOpen ? onOpen(skill.id) : setEditing({ kind: "open", id: skill.id })}>
          <strong>{skill.name}</strong><span>{skill.description}</span>
        </button>
        {skill.mine && <input type="checkbox" role="switch" checked={skill.state === "on"} aria-label={t("copilot.skills.turnOnNamed", { name: skill.name })}
          onChange={(event) => void changeSkill(event.target.checked ? ids.turnOn : ids.turnOff, { id: skill.id }).catch(() => loadSkills(true))}/>}
      </li>)}</ul>
    </section>)}
    {onOpen && templates}
  </div>;
}
