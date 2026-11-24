import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Lock } from "@open-workspace/client-core/ui/icons";
import {
  agentColors, agentEyes, agentPalette, agentPersonaIds, agentShapes, AGENT_COLOR, AGENT_NAME_MAX, AGENT_NOTE_MAX, randomFace,
  type AgentFace, type AgentNote, type AgentPersona, type AgentRule,
} from "@open-workspace/copilot-contracts";
import { changeAgent, useAgent } from "./agent-store";
import { AgentFaceView } from "./face";

/*
 * The person's agent (WA1; WSA-001, WSA-004, WSA-063, WSA-064): its name, persona and face, changed within the set
 * with a draw at random and a reset and never by an upload; each of its rules with the value in effect, who set it and
 * whether it is locked, and what is left for the person to choose, with the reason for what is not; and the notes of
 * its memory, which the person reads, corrects and clears.
 */

const ruleName = (key: string) => key.replace(/^copilot\./, "");
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export function AgentSettings() {
  const t = useT();
  const { agent, error: unread } = useAgent();
  const [draft, setDraft] = useState<{ name: string; persona: AgentPersona; face: AgentFace }>();
  const [rules, setRules] = useState<AgentRule[]>();
  const [groups, setGroups] = useState<Map<string, string>>(new Map());
  const [notes, setNotes] = useState<AgentNote[]>();
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const fail = (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure));
  const loadRules = () => callCapability<AgentRule[]>("copilot.policy.get").then(setRules, fail);
  const loadNotes = () => callCapability<AgentNote[]>("copilot.memory.list").then(setNotes, fail);
  useEffect(() => {
    void loadRules();
    void loadNotes();
    // A group's rule names the group: its name, where the person may see the organization's groups.
    void callCapability<{ id: string; name: string }[]>("organization.group.list").then((found) => setGroups(new Map(found.map((group) => [group.id, group.name]))), () => undefined);
  }, []);
  useEffect(() => { if (agent && !draft) setDraft({ name: agent.name, persona: agent.persona, face: agent.face }); }, [agent, draft]);
  if (!agent || !draft) return <div className="cp-agent" role="status">{unread || t("copilot.loading")}</div>;

  const save = async () => {
    setStatus(""); setError("");
    try {
      const saved = await changeAgent({ name: draft.name, persona: draft.persona, face: draft.face });
      setDraft({ name: saved.name, persona: saved.persona, face: saved.face });
      setStatus(t("copilot.agent.saved"));
    } catch (failure) { fail(failure); }
  };
  const level = (rule: AgentRule) => rule.level === "group"
    ? t("copilot.rules.level.group", { groups: (rule.groups ?? []).map((id) => groups.get(id) ?? id).join(", ") })
    : t(`copilot.rules.level.${rule.level}`);
  const valueName = (value: string | boolean) => t(`copilot.rules.value.${String(value)}`);
  const choose = async (rule: AgentRule, value: string) => {
    setStatus(""); setError("");
    const chosen = value === "" ? null : rule.options.includes("true") ? value === "true" : value;
    try {
      const changed = await callCapability<AgentRule>("copilot.policy.update", { key: rule.key, value: chosen, expectedVersion: rule.version });
      setRules((rules ?? []).map((entry) => entry.key === rule.key ? changed : entry));
    } catch (failure) { fail(failure); }
  };
  const addNote = async () => {
    if (!note.trim()) return;
    try { await callCapability("copilot.memory.save", { text: note }); setNote(""); await loadNotes(); } catch (failure) { fail(failure); }
  };
  const removeNote = async (id?: string) => {
    try { await callCapability("copilot.memory.remove", id ? { id } : {}); await loadNotes(); } catch (failure) { fail(failure); }
  };
  const memoryOff = rules?.find((rule) => ruleName(rule.key) === "agentMemory")?.value === false;

  return <div className="cp-agent">
    <form className="cp-agent-identity" aria-label={t("copilot.agent.title")} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="cp-agent-head">
        <AgentFaceView face={draft.face} seed={agent.id} size={96} label={agent.label} mood="happy" still={agent.state === "suspended" || reducedMotion()}/>
        <div>
          <h3 className="cp-agent-label">{agent.label}</h3>
          {agent.state === "suspended" && <p className="cp-error" role="alert">{t("copilot.agent.suspended")}</p>}
          <p className="cp-intro">{t("copilot.agent.intro")}</p>
        </div>
      </div>
      <div className="cp-field">
        <label htmlFor="cp-agent-name">{t("copilot.agent.name")}</label>
        <input id="cp-agent-name" value={draft.name} maxLength={AGENT_NAME_MAX} required onChange={(event) => setDraft({ ...draft, name: event.target.value })}/>
      </div>
      <div className="cp-field">
        <label htmlFor="cp-agent-persona">{t("copilot.agent.persona")}</label>
        <select id="cp-agent-persona" value={draft.persona} onChange={(event) => setDraft({ ...draft, persona: event.target.value as AgentPersona })}>
          {agentPersonaIds.map((persona) => <option key={persona} value={persona}>{t(`copilot.persona.${persona}`)}</option>)}
        </select>
      </div>
      <fieldset className="cp-field cp-face-controls">
        <legend>{t("copilot.agent.face")}</legend>
        <label htmlFor="cp-agent-shape">{t("copilot.agent.shape")}</label>
        <select id="cp-agent-shape" value={draft.face.shape} onChange={(event) => setDraft({ ...draft, face: { ...draft.face, shape: event.target.value as AgentFace["shape"] } })}>
          {agentShapes.map((shape) => <option key={shape} value={shape}>{t(`copilot.shape.${shape}`)}</option>)}
        </select>
        <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.color")}>
          {agentColors.map(({ value: color, name }) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={draft.face.color === color}
            aria-label={t(`copilot.color.${name}`)} title={color} onClick={() => setDraft({ ...draft, face: { ...draft.face, color } })}/>)}
          <label className="cp-other-color">{t("copilot.agent.otherColor")}
            <input type="color" value={AGENT_COLOR.test(draft.face.color) ? draft.face.color : agentPalette[0]} onChange={(event) => setDraft({ ...draft, face: { ...draft.face, color: event.target.value } })}/></label>
        </div>
        <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.eyes")}>
          {agentEyes.map((color) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={draft.face.eyes === color}
            aria-label={t(color === agentEyes[0] ? "copilot.agent.eyesDark" : "copilot.agent.eyesLight")} onClick={() => setDraft({ ...draft, face: { ...draft.face, eyes: color } })}/>)}
          <label className="cp-other-color">{t("copilot.agent.otherEyes")}
            <input type="color" value={draft.face.eyes} onChange={(event) => setDraft({ ...draft, face: { ...draft.face, eyes: event.target.value } })}/></label>
        </div>
        <div className="cp-face-actions">
          <button type="button" className="secondary" onClick={() => setDraft({ ...draft, face: randomFace() })}>{t("copilot.agent.random")}</button>
          <button type="button" className="secondary" onClick={() => setDraft({ ...draft, face: agent.firstFace })}>{t("copilot.agent.reset")}</button>
        </div>
        <p className="cp-in-effect">{t("copilot.agent.noUpload")}</p>
      </fieldset>
      {status && <p className="cp-outcome" role="status">{status}</p>}
      <div className="cp-profile-actions"><button type="submit" className="primary">{t("copilot.agent.save")}</button></div>
    </form>

    <section className="cp-rules" aria-label={t("copilot.rules.title")}>
      <h3>{t("copilot.rules.title")}</h3>
      <p className="cp-intro">{t("copilot.rules.intro")}</p>
      {!rules ? <p role="status">{t("copilot.loading")}</p> : rules.map((rule) => <div key={rule.key} className="cp-rule" role="group" aria-label={t(`copilot.rule.${ruleName(rule.key)}`)} data-rule={rule.key}>
        <label htmlFor={`cp-rule-${rule.key}`}>{t(`copilot.rule.${ruleName(rule.key)}`)}</label>
        <select id={`cp-rule-${rule.key}`} value={rule.own === undefined ? "" : String(rule.own)} disabled={Boolean(rule.locked)} onChange={(event) => void choose(rule, event.target.value)}>
          <option value="">{t("copilot.rules.useAbove", { value: valueName(rule.value) })}</option>
          {rule.choices.map((choice) => <option key={String(choice.value)} value={String(choice.value)} disabled={!choice.available} title={choice.reason}>
            {choice.available ? valueName(choice.value) : t("copilot.rules.notOffered", { value: valueName(choice.value), reason: choice.reason ?? "" })}</option>)}
        </select>
        <p className="cp-in-effect">
          {t("copilot.rules.inEffect", { value: valueName(rule.value), level: level(rule) })}
          {rule.locked && <span className="cp-source"><Lock size={14}/>{t("copilot.rules.locked", { reason: rule.locked.reason })}</span>}
          {rule.overridden && <span className="cp-source cp-overridden">{t("copilot.rules.overridden", { value: valueName(rule.own!) })}</span>}
        </p>
      </div>)}
    </section>

    <section className="cp-memory" aria-label={t("copilot.memory.title")}>
      <h3>{t("copilot.memory.title")}</h3>
      <p className="cp-intro">{memoryOff ? t("copilot.memory.off") : t("copilot.memory.intro")}</p>
      {notes && !notes.length && <p className="cp-in-effect">{t("copilot.memory.empty")}</p>}
      <ul>{notes?.map((entry) => <li key={entry.id}>{entry.text}
        <button type="button" className="secondary" onClick={() => void removeNote(entry.id)}>{t("copilot.memory.remove")}</button></li>)}</ul>
      {!memoryOff && <form onSubmit={(event) => { event.preventDefault(); void addNote(); }}>
        <label htmlFor="cp-memory-note">{t("copilot.memory.add")}</label>
        <input id="cp-memory-note" value={note} maxLength={AGENT_NOTE_MAX} placeholder={t("copilot.memory.placeholder")} onChange={(event) => setNote(event.target.value)}/>
        <button type="submit" className="secondary">{t("copilot.memory.add")}</button>
      </form>}
      {Boolean(notes?.length) && <button type="button" className="secondary" onClick={() => void removeNote()}>{t("copilot.memory.clear")}</button>}
    </section>
    {error && <p className="cp-error" role="alert">{error}</p>}
  </div>;
}
