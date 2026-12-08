import { useId, useState } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { SetupStepProps } from "@open-workspace/client-core/setup";
import { MessageSquare, RefreshCw } from "@open-workspace/client-core/ui/icons";
import { setupCapabilities } from "@open-workspace/core/setup";
import {
  AGENT_NAME_MAX,
  agentPersonaIds,
  namesFor,
  randomFace,
  type AgentFace,
  type AgentPersona,
  type AgentView,
} from "@open-workspace/copilot-contracts";
import { FirstIdentityConversation } from "./FirstIdentityConversation";
import { SetupModelConsent } from "./SetupModelConsent";
import { FaceControls, FaceShuffleButton } from "./FaceControls";
import { changeAgent, loadAgent, useAgent } from "./agent-store";
import { AgentFaceView } from "./face";
import { SetupPreferences } from "./SetupPreferences";
import "./copilot.css";

interface IdentityDraft {
  name: string;
  persona: AgentPersona;
  face: AgentFace;
  version: number;
}

function hasIdentityChanges(draft: IdentityDraft | undefined, agent: AgentView | undefined): boolean {
  if (!draft || !agent) return false;
  return draft.name.trim() !== agent.name
    || draft.persona !== agent.persona
    || draft.face.shape !== agent.face.shape
    || draft.face.color !== agent.face.color
    || draft.face.eyes !== agent.face.eyes;
}

function AgentIdentityEditor({
  agent,
  draft,
  setDraft,
  thinking,
  setThinking,
  saving,
  setSaving,
  canTalk,
  onSkipIntro,
}: {
  agent: AgentView;
  draft: IdentityDraft | undefined;
  setDraft: React.Dispatch<React.SetStateAction<IdentityDraft | undefined>>;
  thinking: boolean;
  setThinking(value: boolean): void;
  saving: boolean;
  setSaving(value: boolean): void;
  canTalk: boolean;
  onSkipIntro(): Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const nameId = useId();
  const personaId = useId();

  const name = draft?.name ?? agent.name;
  const persona = draft?.persona ?? agent.persona;
  const face = draft?.face ?? agent.face;
  const disabled = saving || agent.state === "suspended";

  function patch(change: Partial<Pick<IdentityDraft, "name" | "persona" | "face">>) {
    setDraft((current) => ({
      name: change.name ?? current?.name ?? agent.name,
      persona: change.persona ?? current?.persona ?? agent.persona,
      face: change.face ?? current?.face ?? agent.face,
      version: current?.version ?? agent.version,
    }));
  }

  function shuffleName() {
    const pool = namesFor(locale);
    const trimmed = name.trim();
    const candidates = pool.filter((candidate) => candidate !== trimmed);
    const next = candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0];
    if (next) patch({ name: next });
  }

  function handleIntroSaved(previous: number, version: number, updated?: { name: string; persona: AgentPersona }) {
    setDraft((current) => {
      if (!current) return undefined;
      return {
        name: updated?.name ?? current.name,
        persona: updated?.persona ?? current.persona,
        face: current.face,
        version: current.version === previous ? version : Math.max(current.version, version),
      };
    });
  }

  return <>
    <div className="cp-identity-card">
      <div className="cp-identity-avatar">
        <AgentFaceView
          face={face}
          seed={agent.id}
          size={112}
          state={thinking ? "thinking" : "idle"}
          mood="happy"
          label={agent.label}
          still={agent.state === "suspended"}
        />
        <FaceShuffleButton disabled={disabled} onShuffle={() => patch({ face: randomFace() })}/>
      </div>

      <div className="cp-identity-fields">
        <div className="cp-field">
          <label htmlFor={nameId}>{t("copilot.agent.name")}</label>
          <div className="cp-name-row">
            <input
              id={nameId}
              type="text"
              value={name}
              maxLength={AGENT_NAME_MAX}
              required
              disabled={disabled}
              onChange={(event) => patch({ name: event.target.value })}
            />
            <button
              type="button"
              className="cp-name-shuffle"
              disabled={disabled}
              aria-label={t("copilot.setup.agent.shuffleName")}
              title={t("copilot.setup.agent.shuffleName")}
              onClick={shuffleName}
            >
              <RefreshCw size={15} aria-hidden="true"/>
            </button>
          </div>
        </div>

        <div className="cp-field">
          <label htmlFor={personaId}>{t("copilot.agent.persona")}</label>
          <select
            id={personaId}
            value={persona}
            disabled={disabled}
            onChange={(event) => patch({ persona: event.target.value as AgentPersona })}
          >
            {agentPersonaIds.map((id) => <option key={id} value={id}>{t(`copilot.persona.${id}`)}</option>)}
          </select>
          <p className="cp-persona-hint">{t(`copilot.personaHint.${persona}`)}</p>
        </div>

        <FaceControls
          compact
          face={face}
          first={agent.firstFace}
          showShuffle={false}
          disabled={disabled}
          onChange={(nextFace) => patch({ face: nextFace })}
        />
      </div>
    </div>

    {agent.state === "suspended" && <p className="setup-error" role="alert">{t("copilot.agent.suspended")}</p>}

    {canTalk ? <details className="cp-hello-fold">
      <summary className="cp-hello-summary">
        <MessageSquare size={16} aria-hidden="true"/>
        <span>{t("copilot.setup.agent.sayHello", { name: name.trim() || agent.name })}</span>
      </summary>
      <div className="cp-hello-body">
        <SetupModelConsent identity>{(scope) =>
          <FirstIdentityConversation
            key={scope}
            onThinking={setThinking}
            onSaving={setSaving}
            onSkip={onSkipIntro}
            onSaved={handleIntroSaved}
          />
        }</SetupModelConsent>
      </div>
    </details> : <p className="setup-note">{t("copilot.setup.agent.waiting")}</p>}
  </>;
}

export interface AgentIdentityStepProps {
  /** Override whether a model is ready for live introduction chat (defaults to deployment `useModelsConfigured()`). */
  modelReady?: boolean;
  /** Show the default step title & lead paragraph (defaults to true). */
  showHeader?: boolean;
  /** Called once identity changes have been saved (or skipped). */
  onComplete?: () => void | Promise<void>;
  /** Optional "Later" / "Skip for now" handler for standalone wizard steps. */
  onLater?: () => void | Promise<void>;
  /** Custom primary button text. */
  primaryLabel?: string;
}

/** Reusable Track B Personal Onboarding step (P2): customize agent name, character, look, and optional intro chat. */
export function AgentIdentityStep({
  modelReady,
  showHeader = true,
  onComplete,
  onLater,
  primaryLabel,
}: AgentIdentityStepProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const { agent, error } = useAgent();
  const [draft, setDraft] = useState<IdentityDraft>();
  const [thinking, setThinking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");

  const changed = hasIdentityChanges(draft, agent);
  const nameValid = Boolean((draft?.name ?? agent?.name ?? "").trim());
  const canTalk = Boolean((modelReady ?? modelsConfigured) && agent?.state === "active");

  async function save(persist: boolean) {
    setSaving(true);
    setFailure("");
    try {
      if (persist && changed && draft) {
        const cleanName = draft.name.trim();
        if (!cleanName) {
          setFailure(t("copilot.setup.agent.nameRequired"));
          setSaving(false);
          return;
        }
        await changeAgent({ name: cleanName, persona: draft.persona, face: draft.face }, draft.version);
        setDraft(undefined);
      }
      await onComplete?.();
    } catch (reason) {
      if (reason instanceof CapabilityRefusal && reason.code === "conflict") {
        setDraft(undefined);
        await loadAgent(true);
      }
      setFailure(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  return <section className="setup-step">
    {showHeader && <>
      <h1>{t("copilot.setup.agent.title")}</h1>
      <p className="setup-lead">{t("copilot.setup.agent.description")}</p>
    </>}
    {agent && <AgentIdentityEditor
      agent={agent}
      draft={draft}
      setDraft={setDraft}
      thinking={thinking}
      setThinking={setThinking}
      saving={saving}
      setSaving={setSaving}
      canTalk={canTalk}
      onSkipIntro={() => save(false)}
    />}
    {!agent && !error && <p role="status">{t("copilot.loading")}</p>}
    {(error || failure) && <p className="setup-error" role="alert">{error || failure}</p>}
    <div className="setup-actions">
      {onLater && <button type="button" onClick={() => void onLater()} disabled={saving}>{t("workspace.setup.later")}</button>}
      {changed && <button type="button" onClick={() => void save(false)} disabled={saving}>{t("copilot.setup.agent.skipChanges")}</button>}
      <button type="button" className="primary" onClick={() => void save(true)} disabled={!agent || !nameValid || saving}>
        {primaryLabel ?? t("copilot.setup.agent.keep")}
      </button>
    </div>
  </section>;
}

export interface AgentWorkAndSkillsStepProps {
  /** Show the default step title & lead paragraph (defaults to true). */
  showHeader?: boolean;
  /** Called when the member finishes choosing work preferences and skills. */
  onComplete?: () => void | Promise<void>;
  /** Optional "Later" handler for standalone wizard steps. */
  onLater?: () => void | Promise<void>;
  /** Custom primary button text. */
  primaryLabel?: string;
}

/** Reusable Track B Personal Onboarding step (P3): proactive mode toggle + active agent skills & picker modal. */
export function AgentWorkAndSkillsStep({
  showHeader = true,
  onComplete,
  onLater,
  primaryLabel,
}: AgentWorkAndSkillsStepProps) {
  const t = useT();
  const { agent, error } = useAgent();
  const [busy, setBusy] = useState(false);

  async function finish() {
    setBusy(true);
    try { await onComplete?.(); } finally { setBusy(false); }
  }

  return <section className="setup-step">
    {showHeader && <>
      <h1>{t("copilot.setup.workSkills.title")}</h1>
      <p className="setup-lead">{t("copilot.setup.workSkills.description")}</p>
    </>}
    {agent && <SetupPreferences key={agent.id} agentId={agent.id}/>}
    {!agent && !error && <p role="status">{t("copilot.loading")}</p>}
    {error && <p className="setup-error" role="alert">{error}</p>}
    <div className="setup-actions">
      {onLater && <button type="button" onClick={() => void onLater()} disabled={busy}>{t("workspace.setup.later")}</button>}
      <button type="button" className="primary" onClick={() => void finish()} disabled={!agent || busy}>
        {primaryLabel ?? t("copilot.setup.workSkills.continue")}
      </button>
    </div>
  </section>;
}

export default function SetupAgent({ step, done, later }: SetupStepProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const { agent, error } = useAgent();
  const [draft, setDraft] = useState<IdentityDraft>();
  const [thinking, setThinking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");

  const changed = hasIdentityChanges(draft, agent);
  const nameValid = Boolean((draft?.name ?? agent?.name ?? "").trim());
  const canTalk = Boolean(!step.waitingFor.length && modelsConfigured && agent?.state === "active");

  async function keep(saveChanges: boolean) {
    setSaving(true);
    setFailure("");
    try {
      if (saveChanges && changed && draft) {
        const cleanName = draft.name.trim();
        if (!cleanName) {
          setFailure(t("copilot.setup.agent.nameRequired"));
          setSaving(false);
          return;
        }
        await changeAgent({ name: cleanName, persona: draft.persona, face: draft.face }, draft.version);
        setDraft(undefined);
      }
      await callCapability(setupCapabilities.finishAgent.id, {});
      done();
    } catch (reason) {
      if (reason instanceof CapabilityRefusal && reason.code === "conflict") {
        setDraft(undefined);
        await loadAgent(true);
      }
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  }

  return <section className="setup-step">
    <h1>{t("copilot.setup.agent.title")}</h1>
    <p className="setup-lead">{t("copilot.setup.agent.description")}</p>
    {agent && <AgentIdentityEditor
      agent={agent}
      draft={draft}
      setDraft={setDraft}
      thinking={thinking}
      setThinking={setThinking}
      saving={saving}
      setSaving={setSaving}
      canTalk={canTalk}
      onSkipIntro={() => keep(false)}
    />}
    {!agent && !error && <p role="status">{t("copilot.loading")}</p>}
    {(error || failure) && <p className="setup-error" role="alert">{error || failure}</p>}
    {agent && <SetupPreferences key={agent.id} agentId={agent.id}/>}
    <div className="setup-actions">
      {later && <button type="button" onClick={later} disabled={saving}>{t("workspace.setup.later")}</button>}
      <button type="button" onClick={() => void keep(false)} disabled={saving}>{t(changed ? "copilot.setup.agent.skipChanges" : "copilot.setup.intro.skip")}</button>
      <button type="button" className="primary" onClick={() => void keep(true)} disabled={!agent || !nameValid || saving}>{t("copilot.setup.agent.keep")}</button>
    </div>
  </section>;
}
