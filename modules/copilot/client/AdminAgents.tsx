import { useCallback, useEffect, useMemo, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import type { SettingTranslation } from "@open-workspace/core/configuration";
import { errorText } from "@open-workspace/client-core/shell";
import { APPOINTMENT_RULES, MEETING_POLICY_RULES, SPACE_POLICY_RULES, type AgentView } from "@open-workspace/copilot-contracts";
import { officeReviewCapabilities } from "@open-workspace/core/office-review";
import {
  PENDING_CHANGES_AUTONOMOUS_SETTING,
  PENDING_CHANGES_DELETE_CELLS_SETTING,
  PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING,
  PENDING_CHANGES_OWN_REQUESTS_SETTING,
  pendingChangeCapabilities,
  WORKTREE_STALE_DISCARD_DAYS_SETTING,
  WORKTREE_STALE_RESYNC_DAYS_SETTING,
  type PromptInjectionFlagView,
  type WorktreeStorageSummary,
} from "@open-workspace/core/pending-changes";
import { formatStorageBytes } from "@open-workspace/core/storage-quota";
import { AgentFaceView } from "./face";
import { OrganizationAgents } from "./OrganizationAgents";
import "./copilot.css";

/*
 * Admin › Apps › Workspace Agent (WSA-041, AGH-030 to AGH-034, HAT-16 to HAT-19, BP60 Part N):
 * - Agents: organization agents and each person's Workspace Agent.
 * - Meetings: 4-level narrowing policy rules, host act ceilings, per-meeting budget & flood limits, and AI features.
 * - Spaces: 4-level narrowing policy rules, space act ceilings, per-space budget & flood limits, and AI features.
 * - Pending changes & safety: initiation defaults, deletion thresholds, worktree staleness/storage, and prompt-injection flags.
 * - Activity: recent appointed agent actions, delegation IDs and link to the full Audit log.
 */

const TABS = ["agents", "meetings", "spaces", "pending", "activity"] as const;
type Tab = (typeof TABS)[number];

interface SettingEntry {
  key: string;
  label: string;
  description: string;
  type: "boolean" | "enum" | "integer" | "number" | "string" | "list";
  options?: string[];
  optionLabels?: Record<string, string>;
  translations?: Record<string, SettingTranslation>;
  narrows?: boolean;
  effective: { value?: unknown; source: string; locked?: { by: string; reason: string } };
  own?: { value?: unknown; version: number; lock?: string };
}
interface GroupItem { id: string; name: string }
interface FeatureItem {
  id: string; name: string; translations?: Record<string, { name?: string; description?: string }>;
  enabled: boolean; availability: { state: string; reason?: string };
}
interface AuditEntry {
  id: string; at: number; capability: string; outcome: string;
  actor: { id: string; name: string; kind: string; agent?: { id: string; name: string } };
  delegation?: { grant?: string; name: string };
  operation?: { appointment?: string; undoes?: string; resource?: { type: string; id: string } };
}

const settingKey = (mod: string, rest: string) => `${mod}.${rest}`;

const MEETING_RULE_KEYS = [
  APPOINTMENT_RULES.host, APPOINTMENT_RULES.attendee,
  MEETING_POLICY_RULES.hear, MEETING_POLICY_RULES.hearWithGuests,
  MEETING_POLICY_RULES.removeParticipant, MEETING_POLICY_RULES.endCall, MEETING_POLICY_RULES.record,
  MEETING_POLICY_RULES.admit, MEETING_POLICY_RULES.mute, MEETING_POLICY_RULES.lock, MEETING_POLICY_RULES.message, MEETING_POLICY_RULES.agenda,
] as const;
const MEETING_LIMIT_KEYS = [
  settingKey("models", "budget.meetingLimit"),
  settingKey("copilot", "callUnpromptedPerHour"),
  settingKey("copilot", "callUnpromptedCooldownSeconds"),
  settingKey("copilot", "callSpeakingShare"),
  settingKey("meet", "agentHostingMinutes"),
] as const;
const MEETING_FEATURES = [
  settingKey("copilot", "callHosting"),
  settingKey("meet", "agentSpeech"),
  settingKey("transcription", "live"),
] as const;

const SPACE_RULE_KEYS = [
  APPOINTMENT_RULES.spaceAgent,
  SPACE_POLICY_RULES.managedMode, SPACE_POLICY_RULES.organizationAgent,
  SPACE_POLICY_RULES.pin, SPACE_POLICY_RULES.decisionLog, SPACE_POLICY_RULES.admit,
  SPACE_POLICY_RULES.todos, SPACE_POLICY_RULES.summaries, SPACE_POLICY_RULES.answer,
] as const;
const SPACE_LIMIT_KEYS = [
  settingKey("models", "budget.spaceMonthlyLimit"),
  settingKey("chat", "agents.perHour"),
  settingKey("chat", "agents.perDay"),
  settingKey("chat", "agents.perThread"),
  settingKey("chat", "agents.waitSeconds"),
] as const;
const SPACE_FEATURES = [
  settingKey("chat", "spaceSummaries"),
  settingKey("chat", "spaceTodos"),
  settingKey("knowledge", "answers"),
] as const;
const PENDING_RULE_KEYS = [
  PENDING_CHANGES_OWN_REQUESTS_SETTING,
  PENDING_CHANGES_AUTONOMOUS_SETTING,
  PENDING_CHANGES_DELETE_CELLS_SETTING,
  PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING,
] as const;
const PENDING_LIMIT_KEYS = [
  WORKTREE_STALE_RESYNC_DAYS_SETTING,
  WORKTREE_STALE_DISCARD_DAYS_SETTING,
] as const;
const AGENT_AUDIT_PREFIXES = [
  settingKey("meet", "agent."),
  settingKey("chat", "agent."),
  settingKey("identity", "delegation."),
  settingKey("identity", "activity."),
  settingKey("copilot", "pendingchange."),
  settingKey("copilot", "injection."),
] as const;

function PolicyControlsPanel({
  area, ruleKeys, limitKeys, featureIds,
}: {
  area: "meetings" | "spaces" | "pending";
  ruleKeys: readonly string[];
  limitKeys: readonly string[];
  featureIds: readonly string[];
}) {
  const t = useT();
  const locale = useLocale();
  const [scope, setScope] = useState<"organization" | "group">("organization");
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [groupId, setGroupId] = useState("");
  const [settings, setSettings] = useState<SettingEntry[]>();
  const [features, setFeatures] = useState<FeatureItem[]>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [lockReason, setLockReason] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");

  useEffect(() => {
    void callCapability<{ groups?: GroupItem[] } | GroupItem[]>("organization.group.list", {})
      .then((res) => setGroups(Array.isArray(res) ? res : res.groups ?? []))
      .catch(() => setGroups([]));
    void callCapability<{ features: FeatureItem[] }>("models.feature.list", {})
      .then((res) => setFeatures(res.features.filter((entry) => featureIds.includes(entry.id))))
      .catch(() => setFeatures([]));
  }, [featureIds]);

  const load = useCallback(async () => {
    if (scope === "group" && !groupId) { setSettings([]); return; }
    setError("");
    try {
      const all = await callCapability<SettingEntry[]>("admin.setting.list", {
        scope, ...(scope === "group" ? { groupId } : {}),
      });
      const wanted = new Set([...ruleKeys, ...(scope === "organization" ? limitKeys : [])]);
      const filtered = all.filter((entry) => wanted.has(entry.key));
      setSettings(filtered);
      setDrafts(Object.fromEntries(filtered.map((entry) => [
        entry.key,
        entry.own?.value !== undefined ? String(entry.own.value)
          : entry.effective.value !== undefined ? String(entry.effective.value) : "",
      ])));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [scope, groupId, ruleKeys, limitKeys]);

  useEffect(() => { void load(); }, [load]);

  const byKey = useMemo(() => new Map((settings ?? []).map((entry) => [entry.key, entry])), [settings]);

  async function saveSetting(entry: SettingEntry, value: unknown, lock?: string | null) {
    setBusy(entry.key);
    setError("");
    setSavedNotice("");
    try {
      await callCapability("admin.setting.change", {
        key: entry.key,
        ...(scope === "group" ? { groupId } : {}),
        expectedVersion: entry.own?.version ?? 0,
        ...(value !== undefined ? { value } : {}),
        ...(lock !== undefined ? { lock } : {}),
      });
      await load();
      setSavedNotice(t("copilot.adminControls.saved"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(undefined);
    }
  }

  const fieldOf = (entry: SettingEntry | undefined, field: "label" | "description") => {
    if (!entry?.translations) return undefined;
    const map: Record<string, string> = {};
    for (const [tag, item] of Object.entries(entry.translations)) if (item[field] !== undefined) map[tag] = item[field]!;
    return map;
  };
  const labelOf = (key: string) => {
    const entry = byKey.get(key);
    return entry ? pickLocalized(entry.label, fieldOf(entry, "label"), locale, `admin.setting.${key}.label`) : key;
  };
  const descriptionOf = (key: string) => {
    const entry = byKey.get(key);
    return entry ? pickLocalized(entry.description, fieldOf(entry, "description"), locale, `admin.setting.${key}.description`) : "";
  };
  const optionOf = (key: string, opt: string) => {
    const entry = byKey.get(key);
    if (!entry) return t(`copilot.adminControls.ruling.${opt}`);
    const translations: Record<string, string> = {};
    for (const [tag, item] of Object.entries(entry.translations ?? {})) if (item.options?.[opt] !== undefined) translations[tag] = item.options[opt]!;
    if (entry.optionLabels?.[opt] !== undefined || Object.keys(translations).length > 0) {
      return pickLocalized(entry.optionLabels?.[opt] ?? opt, translations, locale, `admin.setting.${key}.option.${opt}`);
    }
    return t(`copilot.adminControls.ruling.${opt}`);
  };

  function renderRow(key: string) {
    const entry = byKey.get(key);
    if (!entry) return null;
    const lockedAbove = Boolean(entry.effective.locked && entry.effective.locked.by !== scope);
    const lockedHere = Boolean(entry.own?.lock);
    const isBusy = busy === key;
    const effectiveVal = entry.effective.value;
    return <tr key={key} data-setting-key={key}>
      <td>
        <strong>{labelOf(key)}</strong>
        <div className="ad-hint">{descriptionOf(key)}</div>
        <div className="ad-hint">
          <code>{key}</code> · {t("copilot.adminControls.source", { source: entry.effective.source })}
          {entry.effective.locked && <> · <span className="ad-status task-waiting">{t("copilot.adminControls.locked", { reason: entry.effective.locked.reason })}</span></>}
        </div>
      </td>
      <td>
        {entry.type === "boolean" && <label className="ad-switch">
          <input type="checkbox" role="switch" aria-label={labelOf(key)} checked={effectiveVal !== false} disabled={isBusy || lockedAbove}
            onChange={(event) => void saveSetting(entry, event.target.checked)}/>
          <span>{effectiveVal !== false ? t("copilot.adminControls.on") : t("copilot.adminControls.off")}</span>
        </label>}
        {entry.type === "enum" && entry.options && <select className="ad-input" aria-label={labelOf(key)} value={String(effectiveVal ?? entry.options.at(-1) ?? "")}
          disabled={isBusy || lockedAbove} onChange={(event) => void saveSetting(entry, event.target.value)}>
          {entry.options.map((opt) => <option key={opt} value={opt}>{optionOf(key, opt)}</option>)}
        </select>}
        {(entry.type === "number" || entry.type === "integer") && <div className="ad-row-actions">
          <input className="ad-input" type="number" step={entry.type === "number" ? "any" : 1} min={0} aria-label={labelOf(key)}
            placeholder={t("copilot.adminControls.unset")} value={drafts[key] ?? ""} disabled={isBusy || lockedAbove}
            onChange={(event) => setDrafts((prev) => ({ ...prev, [key]: event.target.value }))}/>
          <button type="button" className="ad-button" disabled={isBusy || lockedAbove} onClick={() => {
            const raw = (drafts[key] ?? "").trim();
            void saveSetting(entry, raw === "" ? undefined : Number(raw));
          }}>{t("copilot.adminControls.save")}</button>
        </div>}
      </td>
      <td className="ad-row-actions">
        {entry.narrows && !lockedAbove && (lockedHere
          ? <button type="button" className="ad-button" disabled={isBusy} onClick={() => void saveSetting(entry, entry.own?.value, null)}>{t("copilot.adminControls.unlock")}</button>
          : <button type="button" className="ad-button" disabled={isBusy} onClick={() => void saveSetting(entry, entry.own?.value ?? effectiveVal, lockReason.trim() || t("copilot.adminControls.defaultLockReason"))}>{t("copilot.adminControls.lock")}</button>)}
      </td>
    </tr>;
  }

  return <section aria-label={t(`copilot.adminControls.${area}.title`)}>
    <p className="ad-lead">{t(`copilot.adminControls.${area}.lead`)}</p>
    <div className="ad-filters">
      <label className="ad-field">{t("copilot.adminControls.scope")}
        <select className="ad-input" aria-label={t("copilot.adminControls.scope")} value={scope} onChange={(event) => setScope(event.target.value as "organization" | "group")}>
          <option value="organization">{t("copilot.adminControls.scope.organization")}</option>
          {groups.length > 0 && <option value="group">{t("copilot.adminControls.scope.group")}</option>}
        </select>
      </label>
      {scope === "group" && <label className="ad-field">{t("copilot.adminControls.group")}
        <select className="ad-input" aria-label={t("copilot.adminControls.group")} value={groupId} onChange={(event) => setGroupId(event.target.value)}>
          <option value="">{t("copilot.adminControls.chooseGroup")}</option>
          {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
      </label>}
      <label className="ad-field">{t("copilot.adminControls.lockReason")}
        <input className="ad-input" aria-label={t("copilot.adminControls.lockReason")} placeholder={t("copilot.adminControls.lockReasonHint")} value={lockReason} onChange={(event) => setLockReason(event.target.value)}/>
      </label>
    </div>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {savedNotice && <p className="ad-message" role="status">{savedNotice}</p>}
    {!settings && !error && <p className="ad-message" role="status">{t("copilot.adminControls.loading")}</p>}
    {settings && <>
      <div className="ad-section">
        <h2>{t(`copilot.adminControls.${area}.rulesHeading`)}</h2>
        <p className="ad-hint">{t("copilot.adminControls.narrowingHint")}</p>
        <table className="ad-table" aria-label={t(`copilot.adminControls.${area}.rulesHeading`)}>
          <thead><tr><th>{t("copilot.adminControls.rule")}</th><th>{t("copilot.adminControls.value")}</th><th>{t("copilot.adminControls.lockColumn")}</th></tr></thead>
          <tbody>{ruleKeys.map(renderRow)}</tbody>
        </table>
      </div>
      {scope === "organization" && <div className="ad-section">
        <h2>{t(`copilot.adminControls.${area}.limitsHeading`)}</h2>
        <p className="ad-hint">{t("copilot.adminControls.budgetsLinkLead")} <a href="#/admin/p/models.ai/policies">{t("copilot.adminControls.openAiModels")}</a></p>
        <table className="ad-table" aria-label={t(`copilot.adminControls.${area}.limitsHeading`)}>
          <thead><tr><th>{t("copilot.adminControls.rule")}</th><th>{t("copilot.adminControls.value")}</th><th>{t("copilot.adminControls.lockColumn")}</th></tr></thead>
          <tbody>{limitKeys.map(renderRow)}</tbody>
        </table>
      </div>}
      {features && features.length > 0 && <div className="ad-section">
        <h2>{t("copilot.adminControls.featuresHeading")}</h2>
        <p className="ad-hint"><a href="#/admin/p/models.ai/features">{t("copilot.adminControls.manageFeatures")}</a></p>
        <table className="ad-table" aria-label={t("copilot.adminControls.featuresHeading")}>
          <thead><tr><th>{t("copilot.adminControls.feature")}</th><th>{t("copilot.adminAgents.state")}</th></tr></thead>
          <tbody>{features.map((feature) => {
            const names = feature.translations && Object.fromEntries(Object.entries(feature.translations).flatMap(([tag, entry]) => entry.name !== undefined ? [[tag, entry.name]] : []));
            return <tr key={feature.id}>
              <td><strong>{pickLocalized(feature.name, names, locale, `models.feature.${feature.id}.name`)}</strong> <code className="ad-code">{feature.id}</code></td>
              <td><span className={`ad-status${feature.enabled && feature.availability.state === "ready" ? "" : " not_loaded"}`}>
                {feature.enabled ? (feature.availability.state === "ready" ? t("copilot.adminControls.ready") : feature.availability.state) : t("copilot.adminControls.off")}
              </span></td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
    </>}
  </section>;
}

function PendingSafetyPanel() {
  const t = useT();
  const locale = useLocale();
  const [storage, setStorage] = useState<WorktreeStorageSummary>();
  const [flags, setFlags] = useState<PromptInjectionFlagView[]>();
  const [clearReasons, setClearReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    const [wtStorage, injFlags] = await Promise.all([
      callCapability<WorktreeStorageSummary>(officeReviewCapabilities.storage, {}).catch(() => undefined),
      callCapability<PromptInjectionFlagView[]>(pendingChangeCapabilities.injectionList, {}).catch(() => []),
    ]);
    setStorage(wtStorage);
    setFlags(injFlags);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function runSweep() {
    setBusy("sweep"); setError(""); setNotice("");
    try {
      const res = await callCapability<{ checked: number; reminded: number; discarded: number }>(officeReviewCapabilities.sweepStale, {});
      setNotice(t("copilot.adminControls.pending.sweepDone", { checked: res.checked, reminded: res.reminded, discarded: res.discarded }));
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  async function clearFlag(flag: PromptInjectionFlagView) {
    const reason = (clearReasons[flag.id] ?? "").trim();
    if (!reason) { setError(t("copilot.adminControls.pending.clearReasonRequired")); return; }
    setBusy(flag.id); setError(""); setNotice("");
    try {
      await callCapability(pendingChangeCapabilities.injectionClear, { id: flag.id, reason });
      setNotice(t("copilot.adminControls.pending.clearedNotice"));
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy("");
    }
  }

  const formatTime = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);

  return <>
    <PolicyControlsPanel area="pending" ruleKeys={PENDING_RULE_KEYS} limitKeys={PENDING_LIMIT_KEYS} featureIds={[]}/>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}

    <section className="ad-section" aria-label={t("copilot.adminControls.pending.storageHeading")}>
      <h2>{t("copilot.adminControls.pending.storageHeading")}</h2>
      {storage && <p className="ad-hint">
        {t("copilot.adminControls.pending.storageSummary", {
          bytes: formatStorageBytes(storage.totalBytes),
          active: storage.activeCount,
          stale: storage.staleCount,
        })}
      </p>}
      <p><button type="button" className="ad-button" disabled={busy !== ""} onClick={() => void runSweep()}>
        {t("copilot.adminControls.pending.runSweep")}
      </button></p>
    </section>

    <section className="ad-section" aria-label={t("copilot.adminControls.pending.injectionHeading")}>
      <h2>{t("copilot.adminControls.pending.injectionHeading")}</h2>
      <p className="ad-hint">{t("copilot.adminControls.pending.injectionLead")}</p>
      {flags && flags.length === 0 && <p className="ad-message">{t("copilot.adminControls.pending.injectionEmpty")}</p>}
      {flags && flags.length > 0 && <table className="ad-table" aria-label={t("copilot.adminControls.pending.injectionHeading")}>
        <thead><tr>
          <th>{t("copilot.adminControls.when")}</th>
          <th>{t("copilot.adminControls.pending.sourceCol")}</th>
          <th>{t("copilot.adminControls.pending.rulesCol")}</th>
          <th>{t("copilot.adminControls.pending.excerptCol")}</th>
          <th>{t("copilot.adminAgents.state")}</th>
          <th>{t("copilot.adminControls.pending.actionCol")}</th>
        </tr></thead>
        <tbody>{flags.map((flag) => <tr key={flag.id}>
          <td>{formatTime(flag.flaggedAt)}</td>
          <td><code>{flag.sourceKind}</code> · {flag.sourceId}</td>
          <td>{flag.matchedRules.join(", ")}</td>
          <td>{flag.excerptRedacted}</td>
          <td><span className={`ad-status${flag.status === "flagged" ? " refused" : ""}`}>{flag.status}</span></td>
          <td>
            {flag.status === "flagged" ? <div className="ad-row-actions">
              <input className="ad-input" type="text" placeholder={t("copilot.adminControls.pending.clearReasonPlaceholder")}
                value={clearReasons[flag.id] ?? ""} onChange={(e) => setClearReasons((prev) => ({ ...prev, [flag.id]: e.target.value }))}/>
              <button type="button" className="ad-button" disabled={busy !== ""} onClick={() => void clearFlag(flag)}>
                {t("copilot.adminControls.pending.clearAction")}
              </button>
            </div> : (flag.clearReason ?? "—")}
          </td>
        </tr>)}</tbody>
      </table>}
    </section>
  </>;
}

function ActivityPanel() {
  const t = useT();
  const locale = useLocale();
  const [records, setRecords] = useState<AuditEntry[]>();
  const [error, setError] = useState("");
  const when = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(at);

  useEffect(() => {
    void callCapability<AuditEntry[]>("admin.audit.list", { limit: 100 }).then((all) => {
      setRecords(all.filter((record) => Boolean(record.operation?.appointment)
        || AGENT_AUDIT_PREFIXES.some((prefix) => record.capability.startsWith(prefix))));
    }, (failure) => setError(errorText(failure)));
  }, []);

  return <section aria-label={t("copilot.adminControls.tab.activity")}>
    <p className="ad-lead">{t("copilot.adminControls.activityLead")}</p>
    <p><a href="#/admin/p/console.audit">{t("copilot.adminControls.openAudit")}</a></p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {!records && !error && <p className="ad-message" role="status">{t("copilot.adminControls.loading")}</p>}
    {records && records.length === 0 && <p className="ad-message">{t("copilot.adminControls.activityEmpty")}</p>}
    {records && records.length > 0 && <table className="ad-table" aria-label={t("copilot.adminControls.tab.activity")}>
      <thead><tr>
        <th>{t("copilot.adminControls.when")}</th>
        <th>{t("copilot.adminAgents.agent")}</th>
        <th>{t("copilot.adminControls.capability")}</th>
        <th>{t("copilot.adminControls.delegationId")}</th>
        <th>{t("copilot.adminAgents.state")}</th>
      </tr></thead>
      <tbody>{records.map((record) => <tr key={record.id}>
        <td>{when(record.at)}</td>
        <td>{record.actor.agent ? `${record.actor.agent.name} (${record.actor.name})` : record.actor.name}</td>
        <td><code className="ad-code">{record.capability}</code></td>
        <td>{(record.operation?.appointment ?? record.delegation?.grant) ? <code className="ad-code">{record.operation?.appointment ?? record.delegation?.grant}</code> : "—"}</td>
        <td><span className={`ad-status${record.outcome === "done" ? "" : " refused"}`}>{record.outcome}</span></td>
      </tr>)}</tbody>
    </table>}
  </section>;
}

export default function AdminAgents({ route = "" }: Partial<AdminPageProps>) {
  const t = useT();
  const [agents, setAgents] = useState<AgentView[]>();
  const [error, setError] = useState("");
  const first = route.split("/")[0];
  const tab: Tab = (TABS as readonly string[]).includes(first) ? first as Tab : "agents";

  useEffect(() => {
    if (tab !== "agents") return;
    void callCapability<AgentView[]>("copilot.agent.list").then(setAgents, (failure) => setError(errorText(failure)));
  }, [tab]);

  return <>
    <h1>{t("copilot.adminAgents.title")}</h1>
    <div className="md-tabs" role="tablist" aria-label={t("copilot.adminAgents.title")}>
      {TABS.map((each) => <a key={each} role="tab" aria-selected={tab === each} className="md-tab"
        href={each === "agents" ? "#/admin/p/copilot.agents" : `#/admin/p/copilot.agents/${each}`}>
        {t(`copilot.adminControls.tab.${each}`)}
      </a>)}
    </div>
    {tab === "agents" && <>
      <OrganizationAgents/>
      <p className="ad-lead">{t("copilot.adminAgents.lead")}</p>
      <p><a href="#/admin/copilot">{t("copilot.adminAgents.rules")}</a></p>
      {error && <p className="ad-error" role="alert">{error}</p>}
      {agents && !agents.length && <p>{t("copilot.adminAgents.empty")}</p>}
      {agents && agents.length > 0 && <table className="cp-admin-agents" aria-label={t("copilot.adminAgents.title")}>
        <thead><tr><th scope="col">{t("copilot.adminAgents.agent")}</th><th scope="col">{t("copilot.agent.persona")}</th><th scope="col">{t("copilot.adminAgents.state")}</th></tr></thead>
        <tbody>{agents.map((agent) => <tr key={agent.id}>
          <td><AgentFaceView face={agent.face} seed={agent.id} size={32} label={agent.label} still/> {agent.label}</td>
          <td>{t(`copilot.persona.${agent.persona}`)}</td>
          <td>{t(`copilot.adminAgents.${agent.state}`)}</td>
        </tr>)}</tbody>
      </table>}
    </>}
    {tab === "meetings" && <PolicyControlsPanel area="meetings" ruleKeys={MEETING_RULE_KEYS} limitKeys={MEETING_LIMIT_KEYS} featureIds={MEETING_FEATURES}/>}
    {tab === "spaces" && <PolicyControlsPanel area="spaces" ruleKeys={SPACE_RULE_KEYS} limitKeys={SPACE_LIMIT_KEYS} featureIds={SPACE_FEATURES}/>}
    {tab === "pending" && <PendingSafetyPanel/>}
    {tab === "activity" && <ActivityPanel/>}
  </>;
}
