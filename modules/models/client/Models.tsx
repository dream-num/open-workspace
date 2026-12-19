import { displayMoney, displayNumber } from "@open-workspace/client-core/localization";
import { displayDate } from "@open-workspace/client-core/model";
import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { refreshSession, useFeatureSuite, useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { CapabilityRefusal, callCapability as capability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Pencil, Plus, RotateCw, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds, type AdminMeResult } from "@open-workspace/core/admin-roles";
import { isFeatureReady as ready, missingSelection, setupIssues, type SetupFeature } from "./setup-selection";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { administers } from "@open-workspace/core/organization";
import LearningDataTab from "./LearningData";
import { modelSupportsReasoningEffort, REASONING_EFFORT_LEVELS, type ReasoningEffortLevel } from "./Setup";
import "./models.css";

const ReleasesTab = lazy(() => import("./ReleasesTab"));

/*
 * Admin › Apps › AI models (docs/design/models.md, section 6), where Google's Admin console keeps its generative AI
 * settings, under Apps. Connections, Models, Features (with the quick set-up), Policies and Usage are tabs of one page.
 * Every action calls the models module's capabilities, or Admin's for a setting of the policy, which decide what the
 * reader may do
 * whatever the page shows: the deployment's administrators connect providers and set the defaults, an organization's
 * turn on each AI feature with the models of its uses (decision 0054); a default by kind is only what is proposed.
 * A key is typed once and only ever said to be set or not.
 */

interface Preset { routes?: string[]; private?: boolean; id: string; name: string; address?: string; key: "required" | "optional"; description: string }
interface Limits { concurrency: number; requestsPerMinute?: number; timeoutMs: number }
interface Connection {
  id: string; name: string; preset: string; address?: string; keySet: boolean; region?: string; route?: string; private: boolean; limits: Limits; enabled: boolean;
  health?: { at: number; ok: boolean; message?: string; models?: number }; version: number; models: number;
}
interface Ref { connection: string; model: string }
interface Model extends Ref {
  connectionName: string; name: string; capabilities: string[]; corrected: boolean; contextLength?: number; price?: { input: number; output: number };
  enabled: boolean; private: boolean; restingUntil?: number;
}
interface Use {
  id: string; module: string; kind: string; needs: string[]; label: string; description: string; enabled: boolean; model?: Ref; fallbacks: Ref[];
  version: number; availability: { state: string; reason?: string }; serving: Ref[];
}
interface FeatureUse {
  id: string; label: string; description: string; kind: string; role: string; followsRole: boolean; proposalFollowsRole: boolean;
  overrideReason?: string; overrideBy?: string; overrideAt?: number;
  needs: string[]; enabled: boolean; model?: Ref; fallbacks: Ref[]; version: number; proposal?: Ref;
  availability: { state: string; reason?: string };
}
interface RoleFeature { feature: string; name: string; uses: string[] }
interface RoleOverride {
  use: string; label: string; feature?: string; featureName?: string; featureEnabled: boolean;
  model: Ref; overrideBy?: string; overrideReason?: string; overrideAt?: number;
}
interface RoleView {
  role: string; name: string; description: string; hidden: boolean; hiddenReason?: string; mainSupportsVision?: boolean;
  model?: Ref; fallback?: Ref; reasoningEffort?: ReasoningEffortLevel; source: "organization" | "deployment_default" | "main_model" | "unset";
  version: number; updatedBy?: string; updatedAt?: number;
  followingFeatureCount: number; followingUseCount: number; followingFeatures: RoleFeature[];
  overrides: RoleOverride[]; spend30dMicros: number; calls30d: number;
}
interface RolePreview {
  role: string; name: string; currentModel?: Ref; currentFallback?: Ref; proposedModel?: Ref; proposedFallback?: Ref;
  affectedFeatureCount: number; affectedUseCount: number; affectedFeatures: RoleFeature[];
  affectedUses: { use: string; label: string; feature?: string; calls30d: number; currentCost30dMicros: number; projectedCost30dMicros?: number }[];
  unaffectedOverrideCount: number; unaffectedOverrides: { use: string; label: string; model: Ref; overrideReason?: string }[];
  currentCost30dMicros: number; projectedCost30dMicros?: number; estimatedDeltaMicros?: number; priceAvailable: boolean;
}
interface Feature extends SetupFeature {
  id: string; module: string; name: string; description: string; translations?: Record<string, { name?: string; description?: string }>;
  sends: string[]; runs: "asked" | "itself"; proposed: boolean; enabled: boolean; version: number;
  new: boolean; withheld: boolean; availability: { state: string; reason?: string }; calls: number; uses: FeatureUse[];
}
interface Usage {
  id: string; at: number; actor: { id: string; name: string }; module: string; use: string; connection: string; connectionName?: string; model: string;
  inputTokens?: number; outputTokens?: number; costMicros?: number; durationMs: number; outcome: string; detail?: string; attempt: number;
  meter: Meter; place?: { type: string; id: string }; app?: { id: string; name: string };
}
/** Whose cost a call is (AGP-073, AGH-031, M.4), as models.usage.list and models.policy.get name the lines. */
const meters = ["conversation", "onItsOwn", "meetingHost", "spaceAgent", "organizationAgent", "service", "replay"] as const;
type Meter = (typeof meters)[number];

const RELEASES_NOTICE_KEY = "ow.models.releasesNotice";
const MODELS_PRIVILEGES = [
  adminPrivilegeIds.modelsConnectionsManage,
  adminPrivilegeIds.modelsBudgetManage,
  adminPrivilegeIds.modelsFeaturesManage,
  adminPrivilegeIds.modelsLearningManage,
  adminPrivilegeIds.modelsReleasePromote,
  adminPrivilegeIds.modelsProcessManage,
  adminPrivilegeIds.modelsAssetsManage,
  adminPrivilegeIds.modelsTraceRead,
] as const;

const tabs = ["roles", "connections", "models", "features", "policies", "usage", "learning", "releases"] as const;
type Tab = (typeof tabs)[number];
const modelRequiredTabs: ReadonlySet<Tab> = new Set(["roles", "learning", "releases"]);
const aiOperationsTabs: ReadonlySet<Tab> = new Set(["learning", "releases"]);
const FOLLOW_ROLE = "__role__";
const capabilities = ["chat", "tools", "structured-output", "images-in", "reasoning", "embedding", "transcription", "speech", "translation", "image"];
const kindNeeds: Record<string, string[]> = { chat: ["chat"], fast: ["chat"], vision: ["chat", "images-in"], embedding: ["embedding"], speech: ["speech"], transcription: ["transcription"], translation: ["translation"], image: ["image"] };
const same = (left?: Ref, right?: Ref) => Boolean(left && right && left.connection === right.connection && left.model === right.model);
const keyOf = (ref: Ref) => `${ref.connection}/${ref.model}`;
const refOf = (key: string): Ref | null => { const at = key.indexOf("/"); return at < 0 ? null : { connection: key.slice(0, at), model: key.slice(at + 1) }; };
const usableModels = (models: Model[] | undefined, kind: string, needs: string[] = [], enabledConnections?: ReadonlySet<string>) =>
  (models ?? []).filter((model) =>
    model.enabled
    && (!enabledConnections || enabledConnections.has(model.connection))
    && [...(needs.includes("live-voice") || needs.includes("live-interpretation") ? [] : kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[kind] ?? []), ...needs].every((need) => model.capabilities.includes(need)));
const modelLabel = (models: Model[] | undefined, ref: Ref) => {
  const model = models?.find((each) => same(each, ref));
  return model ? `${model.name} · ${model.connectionName}` : ref.model;
};
const formatUsd = (micros: number) =>
  displayMoney(micros / 1_000_000, "USD", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const formatDeltaUsd = (micros: number) => `${micros > 0 ? "+" : ""}${formatUsd(micros)}`;

/** What the reader may do, gated on BP57 admin privileges rather than raw org role checks. */
function useReader() {
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const [adminMe, setAdminMe] = useState<AdminMeResult | null | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void capability<AdminMeResult>("admin.me")
      .then((me) => { if (active) setAdminMe(me); })
      .catch(() => { if (active) setAdminMe(null); });
    return () => { active = false; };
  }, [principal?.user?.id, principal?.workspace?.id]);

  const hasPriv = (privilege: string) => {
    if (deployment) return true;
    if (adminMe) return adminMe.isUnrestrictedAdmin || adminMe.privileges.includes(privilege);
    return adminMe === null && administers(principal?.workspace?.role);
  };
  const anyModelsAccess = deployment
    || (adminMe
      ? (adminMe.isUnrestrictedAdmin || MODELS_PRIVILEGES.some((priv) => adminMe.privileges.includes(priv)))
      : adminMe === null && administers(principal?.workspace?.role));

  return {
    loading: adminMe === undefined && !deployment,
    deployment,
    administers: anyModelsAccess,
    canManageConnections: hasPriv(adminPrivilegeIds.modelsConnectionsManage),
    canManageBudget: hasPriv(adminPrivilegeIds.modelsBudgetManage),
    canManageFeatures: hasPriv(adminPrivilegeIds.modelsFeaturesManage),
    canManageLearning: hasPriv(adminPrivilegeIds.modelsLearningManage),
    canManageReleases: hasPriv(adminPrivilegeIds.modelsReleasePromote),
    canReadTraces: hasPriv(adminPrivilegeIds.modelsTraceRead),
  };
}

/** A refusal in the reader's words: the server's reason, which says what to do. */
function useRefusal() {
  const t = useT();
  return (error: unknown) => error instanceof CapabilityRefusal && error.code === "internal" ? t("models.noServer") : errorText(error);
}

/** A capability's answer, read when the tab opens and again on `reload`. */
function useAnswer<T>(id: string, input: object = {}) {
  const refusal = useRefusal();
  const [answer, setAnswer] = useState<T>();
  const [failure, setFailure] = useState("");
  const key = JSON.stringify(input);
  const pass = useRef(0);
  const reload = useCallback(() => {
    const version = ++pass.current;
    capability<T>(id, JSON.parse(key) as object)
      .then((value) => { if (pass.current === version) { setAnswer(value); setFailure(""); } })
      .catch((error: unknown) => { if (pass.current === version) setFailure(refusal(error)); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  useEffect(reload, [reload]);
  return { answer, failure, reload };
}

function Failure({ text }: { text: string }) {
  return text ? <p className="ad-error" role="alert">{text}</p> : null;
}

/** A dialog with a form: a title, the fields, and Cancel beside the button that does it. It stays open with the reason when refused. */
function FormDialog({ title, action, onClose, onSubmit, onReload, disabled, children }: {
  title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; onReload?: () => void; disabled?: boolean; children: ReactNode;
}) {
  const t = useT();
  const refusal = useRefusal();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [stale, setStale] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || stale) return;
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) {
      setFailure(refusal(error));
      setStale(Boolean(onReload && error instanceof CapabilityRefusal && (error.code === "conflict" || error.code === "not_found")));
      setBusy(false);
    }
  };
  return <Modal className="file-dialog md-dialog" labelledBy="md-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="md-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("models.cancel")}</button>
        {stale ? <button type="button" className="text-button" onClick={onReload}>{t("models.connections.reload")}</button>
          : <button className="text-button" disabled={busy || disabled}>{action}</button>}
      </div>
    </form>
  </Modal>;
}

export default function AiModels({ route }: AdminPageProps) {
  const t = useT();
  const reader = useReader();
  const modelsConfigured = useModelsConfigured();
  const aiOperationsEnabled = useFeatureSuite(FEATURE_SUITES.aiOperations);
  useEffect(() => { void refreshSession(); }, []);
  const [first, second] = route.split("/");
  const visibleTabs = tabs.filter((each) =>
    (modelsConfigured || !modelRequiredTabs.has(each))
    && (aiOperationsEnabled || !aiOperationsTabs.has(each)),
  );
  // The Uses tab became Features (decision 0054), Roles is default when a model is configured (Connections otherwise; BP70 / Part P.3),
  // and feedback spike links route into Learning (BP69).
  const defaultTab: Tab = modelsConfigured ? "roles" : "connections";
  const tab: Tab = first === "uses" ? "features" : first === "feedback" ? "learning" : (tabs as readonly string[]).includes(first) ? first as Tab : defaultTab;
  const blockedByNoModel = !modelsConfigured && modelRequiredTabs.has(tab);
  const activeTab = useRef<HTMLAnchorElement>(null);
  useEffect(() => { activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [tab, modelsConfigured, aiOperationsEnabled]);
  const blockedBySuite = !blockedByNoModel && !aiOperationsEnabled && aiOperationsTabs.has(tab);
  const setUp = modelsConfigured && (tab === "roles" || tab === "features") && second === "setup";
  const openSetUp = (open: boolean) => { location.hash = `#/admin/p/models.ai/${tab}${open ? "/setup" : ""}`; };
  return <>
    <h1>{t("models.title")}</h1>
    <p className="ad-lead">{t("models.lead")}</p>
    <div className="ad-tabs" role="tablist" aria-label={t("models.title")}>
      {visibleTabs.map((each) => <a key={each} ref={tab === each ? activeTab : undefined} role="tab" aria-selected={tab === each} className="ad-tab" href={`#/admin/p/models.ai/${each}`}>{t(`models.tab.${each}`)}</a>)}
    </div>
    {reader.administers && reader.canManageFeatures && <NewFeatures/>}
    {reader.loading && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {!reader.loading && !reader.administers && <p className="ad-message">{t("models.notAdministrator")}</p>}
    {reader.administers && blockedByNoModel && <section className="ad-section" data-testid="models-tab-no-model">
      <p className="ad-message" role="status">{t("models.noModelTab.body")}</p>
      <p><a className="ad-button primary" href="#/admin/p/models.ai/connections">{t("models.noModelTab.action")}</a></p>
    </section>}
    {reader.administers && blockedBySuite && <section className="ad-section" data-testid="models-tab-suite-disabled">
      <p className="ad-message" role="status">{t("models.suiteDisabledTab.body")}</p>
      <p><a className="ad-button primary" href="#/admin/p/workspace.featureSuites">{t("models.suiteDisabledTab.action")}</a></p>
    </section>}
    {reader.administers && !blockedByNoModel && tab === "roles" && <RolesTab setUp={setUp} onSetUp={openSetUp} canEdit={reader.canManageBudget} canReplay={reader.canManageReleases && aiOperationsEnabled}/>}
    {reader.administers && tab === "connections" && <ConnectionsTab deployment={reader.deployment || reader.canManageConnections}/>}
    {reader.administers && tab === "models" && <ModelsTab deployment={reader.deployment || reader.canManageConnections}/>}
    {reader.administers && tab === "features" && <FeaturesTab setUp={setUp} onSetUp={openSetUp} modelsConfigured={modelsConfigured}/>}
    {reader.administers && tab === "policies" && <PoliciesTab canEdit={reader.canManageBudget}/>}
    {reader.administers && tab === "usage" && <UsageTab/>}
    {reader.administers && !blockedByNoModel && !blockedBySuite && tab === "learning" && <LearningDataTab canManageLearning={reader.canManageLearning}/>}
    {reader.administers && !blockedByNoModel && !blockedBySuite && tab === "releases" && <Suspense fallback={<p className="ad-message" role="status">{t("models.loading")}</p>}><ReleasesTab canManageLearning={reader.canManageLearning}/></Suspense>}
  </>;
}

/**
 * Admin › Apps › AI models › Roles (Part R, decision 0078): the first tab of AI models administration.
 * Each of the eight named roles maps to a primary model and an optional fallback; Images in is hidden while
 * Main model already reads images. Changing a role previews affected features and 30-day cost delta first.
 */
function RolesTab({ setUp, onSetUp, canEdit, canReplay }: { setUp: boolean; onSetUp: (open: boolean) => void; canEdit: boolean; canReplay: boolean }) {
  const t = useT();
  const roles = useAnswer<{ roles: RoleView[] }>("models.role.list");
  const models = useAnswer<Model[]>("models.model.list");
  const connections = useAnswer<Connection[]>("models.connection.list");
  const [editingRole, setEditingRole] = useState<string>();
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  const label = (ref: Ref) => modelLabel(models.answer, ref);
  const editing = roles.answer?.roles.find((entry) => entry.role === editingRole);
  const visible = (roles.answer?.roles ?? []).filter((entry) => !entry.hidden);
  const enabledConnections = connections.answer ? new Set(connections.answer.filter((connection) => connection.enabled).map((connection) => connection.id)) : undefined;
  const hasUsableModels = (models.answer ?? []).some((model) => model.enabled && (!enabledConnections || enabledConnections.has(model.connection)));
  const reloadAll = () => { roles.reload(); models.reload(); connections.reload(); };
  return <section aria-labelledby="md-roles">
    <div className="md-heading">
      <p id="md-roles" className="ad-message">{t("models.roles.lead")}</p>
      {hasUsableModels && canEdit && <button type="button" className="ad-button primary" onClick={() => onSetUp(true)}>{t("models.setup.open")}</button>}
    </div>
    <Failure text={roles.failure || models.failure || connections.failure}/>
    {connections.answer && connections.answer.length === 0 && <div className="md-notice">
      <p>{t("models.roles.noConnections")}</p>
      <a className="ad-button primary" href="#/admin/p/models.ai/connections">{t("models.roles.goConnections")}</a>
    </div>}
    {!roles.answer && !roles.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {roles.answer && <div className="ad-scroll"><table className="ad-table ad-records md-table" aria-label={t("models.tab.roles")}>
      <thead><tr>
        <th>{t("models.roles.role")}</th>
        <th>{t("models.roles.model")}</th>
        <th>{t("models.roles.fallback")}</th>
        <th>{t("models.roles.following")}</th>
        <th>{t("models.roles.spend30d")}</th>
        <th><span className="ad-hidden">{t("models.actions")}</span></th>
      </tr></thead>
      <tbody>{visible.map((entry) => {
        const roleName = t(`models.roles.${entry.role}`);
        const expanded = Boolean(openOverrides[entry.role]);
        return <Fragment key={entry.role}>
          <tr data-role={entry.role}>
            <td className="ad-record-title">
              <strong>{roleName}</strong>
              <span className="md-sub">{t(`models.roles.${entry.role}.about`)}</span>
              {entry.role === "chat" && entry.mainSupportsVision && <span className="md-chips md-declared">
                <span className="md-chip">{t("models.roles.handlesImagesIn")}</span>
              </span>}
            </td>
            <td data-label={t("models.roles.model")}>
              {entry.model ? <>
                <span>{label(entry.model)}</span>
                {entry.source === "deployment_default" && <span className="md-sub">{t("models.roles.fromDefault")}</span>}
                {entry.reasoningEffort && <span className="md-chips md-declared">
                  <span className="md-chip">{t("models.roles.reasoningEffortBadge", { effort: t(`models.reasoningEffort.${entry.reasoningEffort}`) })}</span>
                </span>}
              </> : <span className="md-sub">{t("models.roles.unset")}</span>}
            </td>
            <td data-label={t("models.roles.fallback")}>{entry.fallback ? <span>{label(entry.fallback)}</span> : <span className="md-sub">{t("models.roles.noFallback")}</span>}</td>
            <td data-label={t("models.roles.following")}>
              <div className="md-role-summary">
                <span>{t("models.roles.followingCount", { count: entry.followingFeatureCount })}</span>
                {entry.followingFeatures.length > 0 && <span className="md-sub">{entry.followingFeatures.map((each) => each.name).join(", ")}</span>}
                {entry.overrides.length > 0 && <button type="button" className="md-link" aria-expanded={expanded}
                  aria-label={t("models.roles.overridesOf", { role: roleName })}
                  onClick={() => setOpenOverrides((current) => ({ ...current, [entry.role]: !current[entry.role] }))}>
                  {t("models.roles.overridesCount", { count: entry.overrides.length })}
                </button>}
              </div>
            </td>
            <td data-label={t("models.roles.spend30d")} className="md-spend-cell">
              {formatUsd(entry.spend30dMicros)}
              <span className="md-sub">{t("models.features.callsValue", { count: entry.calls30d })}</span>
            </td>
            <td className="md-row-actions">
              <button type="button" className="ad-button" disabled={!canEdit && !canReplay} aria-label={t("models.roles.changeName", { role: roleName })}
                onClick={() => setEditingRole(entry.role)}>{t("models.roles.change")}</button>
            </td>
          </tr>
          {expanded && entry.overrides.length > 0 && <tr className="md-overrides-row" data-role-overrides={entry.role}>
            <td colSpan={6}>
              <ul className="md-overrides-list">
                {entry.overrides.map((override) => <li key={override.use}>
                  <span className="md-badge-override">{t("models.features.overridesRole")}</span>
                  <strong>{override.featureName ? `${override.featureName} — ${override.label}` : override.label}</strong>
                  <span>{label(override.model)}</span>
                  {override.overrideBy && <span className="md-sub">{t("models.roles.overrideBy", { who: override.overrideBy })}</span>}
                  <span className="md-sub">{override.overrideReason ?? t("models.roles.overrideNoReason")}</span>
                </li>)}
              </ul>
            </td>
          </tr>}
        </Fragment>;
      })}</tbody>
    </table></div>}
    {editing && <EditRoleDialog key={`${editing.role}:${editing.version}`} role={editing} models={models.answer ?? []} connections={connections.answer ?? []} enabledConnections={enabledConnections} label={label}
      canEdit={canEdit} canReplay={canReplay}
      onClose={() => setEditingRole(undefined)} onDone={reloadAll}/>}
    {setUp && <QuickSetUp onClose={() => onSetUp(false)} onDone={reloadAll}/>}
  </section>;
}

/** Changing a role's primary and fallback models: Part R.3 "Replay first" is the primary save action; "Save immediately" stays secondary. */
function EditRoleDialog({ role, models, connections, enabledConnections, label, canEdit, canReplay, onClose, onDone }: {
  role: RoleView; models: Model[]; connections: Connection[]; enabledConnections?: ReadonlySet<string>; label: (ref: Ref) => string; canEdit: boolean; canReplay: boolean; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const refusal = useRefusal();
  const roleName = t(`models.roles.${role.role}`);
  const [modelKey, setModelKey] = useState(role.model ? keyOf(role.model) : "");
  const [fallbackKey, setFallbackKey] = useState(role.fallback ? keyOf(role.fallback) : "");
  const [reasoningEffort, setReasoningEffort] = useState<string>(role.reasoningEffort ?? "");
  const [preview, setPreview] = useState<RolePreview>();
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewFailure, setPreviewFailure] = useState("");
  const [busyAction, setBusyAction] = useState<"replay" | "immediate" | null>(null);
  const [actionFailure, setActionFailure] = useState("");
  const [stale, setStale] = useState(false);
  const pass = useRef(0);
  const options = usableModels(models, role.role, [], enabledConnections);
  const fallbackOptions = options.filter((entry) => keyOf(entry) !== modelKey);

  useEffect(() => {
    const version = ++pass.current;
    setPreviewBusy(true);
    setPreviewFailure("");
    capability<RolePreview>("models.role.preview", {
      role: role.role,
      model: refOf(modelKey),
      fallback: refOf(fallbackKey),
    }).then((value) => {
      if (pass.current === version) { setPreview(value); setPreviewBusy(false); }
    }).catch((error: unknown) => {
      if (pass.current === version) { setPreviewFailure(refusal(error)); setPreviewBusy(false); }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role.role, modelKey, fallbackKey]);

  const selectedModel = refOf(modelKey);
  const selectedFallback = refOf(fallbackKey);
  const selectedModelEntry = selectedModel ? models.find((entry) => same(entry, selectedModel)) : undefined;
  const selectedConn = selectedModel ? connections.find((entry) => entry.id === selectedModel.connection) : undefined;
  const showEffort = Boolean(
    selectedModelEntry && selectedConn && modelSupportsReasoningEffort(selectedConn.preset, selectedModelEntry.model, selectedModelEntry.capabilities),
  );

  async function replayFirst(event: FormEvent) {
    event.preventDefault();
    if (busyAction || !selectedModel || !canReplay) return;
    setBusyAction("replay");
    setActionFailure("");
    try {
      const proposed = await capability<{ release: { id: string; versionNumber: number; name: string } }>("models.release.propose", {
        name: t("models.roles.replayReleaseName", { role: roleName }),
        description: t("models.roles.replayReleaseDescription", { role: roleName, model: label(selectedModel) }),
        changes: {
          roles: {
            [role.role]: {
              model: selectedModel,
              ...(selectedFallback ? { fallback: selectedFallback } : {}),
              ...(showEffort && reasoningEffort ? { reasoningEffort } : {}),
            },
          },
        },
      });
      const replayed = await capability<{ replay: { passed: boolean; scores: { overallCandidateAccuracy: number; interceptedSideEffects: number }; failingCases: unknown[] } }>(
        "models.release.replay",
        { releaseId: proposed.release.id },
      );
      const rp = replayed.replay;
      const notice = rp.passed
        ? t("models.roles.replayFirstPassed", {
            version: proposed.release.versionNumber,
            acc: Math.round(rp.scores.overallCandidateAccuracy * 100),
            intercepted: rp.scores.interceptedSideEffects,
          })
        : t("models.roles.replayFirstFailed", {
            version: proposed.release.versionNumber,
            failed: rp.failingCases.length,
          });
      try { sessionStorage.setItem(RELEASES_NOTICE_KEY, notice); } catch { /* ignore storage errors */ }
      onDone();
      onClose();
      location.hash = "#/admin/p/models.ai/releases";
    } catch (error) {
      setActionFailure(refusal(error));
      setBusyAction(null);
    }
  }

  async function saveImmediately() {
    if (busyAction || stale || !canEdit) return;
    setBusyAction("immediate");
    setActionFailure("");
    try {
      const effortChanged = showEffort && reasoningEffort !== (role.reasoningEffort ?? "");
      await capability("models.role.update", {
        role: role.role,
        expectedVersion: role.version,
        model: selectedModel,
        fallback: selectedFallback,
        ...(effortChanged ? { reasoningEffort: reasoningEffort || null } : {}),
      });
      onDone();
      onClose();
    } catch (error) {
      setActionFailure(refusal(error));
      setStale(Boolean(error instanceof CapabilityRefusal && (error.code === "conflict" || error.code === "not_found")));
      setBusyAction(null);
    }
  }

  return <Modal className="file-dialog md-dialog" labelledBy="md-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => {
      if (canReplay) {
        void replayFirst(event);
      } else {
        event.preventDefault();
        void saveImmediately();
      }
    }}>
      <h2 id="md-dialog-title">{t("models.roles.editTitle", { role: roleName })}</h2>
      <p>{t("models.roles.editLead")}</p>
      <label className="md-field">{t("models.roles.selectModel")}
        <SelectControl value={modelKey} onChange={(event) => {
          const next = event.target.value;
          setModelKey(next);
          if (next && next === fallbackKey) setFallbackKey("");
        }}>
          <option value="">{t("models.roles.unset")}</option>
          {options.map((entry) => <option key={keyOf(entry)} value={keyOf(entry)}>{label(entry)}</option>)}
        </SelectControl>
      </label>
      <label className="md-field">{t("models.roles.selectFallback")}
        <SelectControl value={fallbackKey} onChange={(event) => setFallbackKey(event.target.value)}>
          <option value="">{t("models.roles.noFallback")}</option>
          {fallbackOptions.map((entry) => <option key={keyOf(entry)} value={keyOf(entry)}>{label(entry)}</option>)}
        </SelectControl>
      </label>
      {showEffort && <label className="md-field">{t("models.roles.selectReasoningEffort")}
        <SelectControl value={reasoningEffort} onChange={(event) => setReasoningEffort(event.target.value)}>
          <option value="">{t("models.reasoningEffort.default")}</option>
          {REASONING_EFFORT_LEVELS.map((level) => <option key={level} value={level}>{t(`models.reasoningEffort.${level}`)}</option>)}
        </SelectControl>
      </label>}
      <div className="md-impact" role="region" aria-label={t("models.roles.impactTitle")}>
        <h3>{t("models.roles.impactTitle")}</h3>
        {previewBusy && !preview && <p role="status">{t("models.roles.impactLoading")}</p>}
        {previewFailure && <p className="error" role="alert">{previewFailure}</p>}
        {preview && <>
          {preview.affectedFeatureCount > 0
            ? <p>{t("models.roles.impactAffected", { count: preview.affectedFeatureCount, names: preview.affectedFeatures.map((each) => each.name).join(", ") })}</p>
            : preview.affectedUseCount > 0
              ? <p>{t("models.roles.impactAffected", { count: preview.affectedUseCount, names: preview.affectedUses.map((each) => each.label).join(", ") })}</p>
              : <p>{t("models.roles.impactNone")}</p>}
          {preview.unaffectedOverrideCount > 0 && <p>{t("models.roles.impactOverrides", { count: preview.unaffectedOverrideCount })}</p>}
          {(preview.affectedUseCount > 0 || preview.currentCost30dMicros > 0) && (
            preview.priceAvailable && preview.projectedCost30dMicros !== undefined && preview.estimatedDeltaMicros !== undefined
              ? <p>{t("models.roles.impactCost", {
                current: formatUsd(preview.currentCost30dMicros),
                projected: formatUsd(preview.projectedCost30dMicros),
                delta: formatDeltaUsd(preview.estimatedDeltaMicros),
              })}</p>
              : <p>{t("models.roles.impactNoPrice", { current: formatUsd(preview.currentCost30dMicros) })}</p>
          )}
        </>}
      </div>
      {actionFailure && <p className="error" role="alert">{actionFailure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("models.cancel")}</button>
        {stale
          ? <button type="button" className="text-button" onClick={onDone}>{t("models.connections.reload")}</button>
          : <>
            <button
              type={canReplay ? "button" : "submit"}
              className={canReplay ? "ad-button" : "ad-button primary"}
              disabled={Boolean(busyAction) || !canEdit}
              onClick={canReplay ? () => void saveImmediately() : undefined}
            >
              {t("models.roles.saveImmediately")}
            </button>
            {canReplay && (
              <button type="submit" className="ad-button primary" disabled={Boolean(busyAction) || !selectedModel}>
                {busyAction === "replay" ? t("models.roles.replaying") : t("models.roles.replayFirst")}
              </button>
            )}
          </>}
      </div>
    </form>
  </Modal>;
}

function useRouteLabel() {
  const t = useT();
  return (name: string) => {
    if (name === "default") return t("models.network.default");
    if (name === "direct") return t("models.network.direct");
    if (name === "macos") return t("models.network.macos");
    if (name === "system") return t("models.network.system");
    return t("models.network.profile", { name });
  };
}

function routeChoices(preset: Preset | undefined, route: string, own: boolean, address: string) {
  const routes = preset?.routes ?? ["default", "direct"];
  const proxyAllowed = !own && /^https:\/\//i.test(address.trim() || preset?.address || "");
  const valid = routes.includes(route) && (proxyAllowed || route === "default" || route === "direct");
  return { routes, proxyAllowed, valid };
}

function NetworkRoute({ preset, route, value, own, address }: {
  preset?: Preset; route: string; value: (route: string) => void; own: boolean; address: string;
}) {
  const t = useT();
  const label = useRouteLabel();
  const { routes, valid, proxyAllowed } = routeChoices(preset, route, own, address);
  const profiles = routes.filter(name => !["default", "direct", "system", "macos"].includes(name));
  const named = profiles.includes(route);
  const local = routes.includes("macos");
  const environment = routes.includes("system");
  const choice = (name: string, title: string, disabled = false) =>
    <label className="md-check"><input type="radio" name="modelRoute" value={name} checked={route === name}
      disabled={disabled} onChange={() => value(name)}/>{title}</label>;
  let hint = t("models.network.help");
  if (!proxyAllowed) hint = t("models.network.private");
  else if (!local && !environment && route === "default") hint = t("models.network.none");
  else if (route === "macos") hint = t("models.network.macHint");
  else if (route === "system") hint = t("models.network.envHint");
  else if (named) hint = t("models.network.namedHint");
  return <>
    <fieldset className="md-choices md-network">
      <legend>{t("models.network.label")}</legend>
      {choice("default", label("default"))}
      {choice("direct", label("direct"))}
      {(local || !environment) && choice("macos", local ? label("macos") : t("models.network.unavailable"), !local || !proxyAllowed)}
      {environment && choice("system", label("system"), !proxyAllowed)}
      {profiles.length > 0 && choice(named ? route : profiles[0], t("models.network.named"), !proxyAllowed)}
    </fieldset>
    {named && <label className="md-field">{t("models.network.profileName")}
      <SelectControl value={route} disabled={!proxyAllowed} onChange={event => value(event.target.value)}>
        {profiles.map(name => <option key={name} value={name}>{name}</option>)}
      </SelectControl>
    </label>}
    <p className="md-hint" role="status">{valid || !proxyAllowed ? hint : t("models.network.missing")}</p>
  </>;
}

function ConnectionsTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const connections = useAnswer<Connection[]>("models.connection.list");
  const presets = useAnswer<Preset[]>("models.preset.list");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditing] = useState<string>();
  const editing = connections.answer?.find(({ id }) => id === editingId);
  const [removing, setRemoving] = useState<Connection>();
  const [testing, setTesting] = useState<string>();
  const routeLabel = useRouteLabel();
  const [timings, setTimings] = useState<Record<string, Record<string, number>>>({});
  const [failure, setFailure] = useState("");
  const presetName = (id: string) => presets.answer?.find((preset) => preset.id === id)?.name ?? id;
  const when = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });
  const reloadConnections = () => { connections.reload(); void refreshSession(); };
  async function test(connection: Connection) {
    setTesting(connection.id);
    setFailure("");
    try {
      const result = await capability<{ ok: boolean; elapsedMs?: number; connection: Connection }>("models.connection.test", { id: connection.id });
      const ms = result.elapsedMs;
      if (result.ok && ms !== undefined) {
        const target = JSON.stringify([connection.id, result.connection.address]);
        setTimings(previous => ({ ...previous, [target]: { ...previous[target], [result.connection.route ?? "default"]: ms } }));
      }
    } catch (error) { setFailure(refusal(error)); }
    setTesting(undefined);
    reloadConnections();
  }
  return <section aria-labelledby="md-connections">
    <div className="md-heading">
      <p id="md-connections" className="ad-message">{t("models.connections.lead")}</p>
      <button type="button" className="ad-button primary md-icon-button" disabled={!deployment} title={deployment ? undefined : t("models.deploymentOnly")}
        onClick={() => { presets.reload(); setAdding(true); }}><Plus size={16}/>{t("models.connections.add")}</button>
    </div>
    <Failure text={connections.failure || presets.failure || failure}/>
    {connections.answer?.some((connection) => connection.health?.ok) && <div className="md-notice md-offer">
      <p>{t("models.setup.offer")}</p>
      <a className="ad-button primary" href="#/admin/p/models.ai/roles/setup">{t("models.setup.open")}</a>
    </div>}
    {!connections.answer && !connections.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {connections.answer && (connections.answer.length === 0
      ? <p className="ad-message">{t("models.connections.none")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records md-table md-table-connections" aria-label={t("models.tab.connections")}>
        <thead><tr>
          <th>{t("models.name")}</th><th>{t("models.connections.kind")}</th><th>{t("models.connections.region")}</th><th>{t("models.connections.data")}</th>
          <th>{t("models.connections.key")}</th><th>{t("models.connections.status")}</th><th><span className="ad-hidden">{t("models.actions")}</span></th>
        </tr></thead>
        <tbody>{connections.answer.map((connection) => <tr key={connection.id} className={connection.enabled ? undefined : "md-off"}>
          <td className="ad-record-title"><strong>{connection.name}</strong>{connection.address && <span className="md-sub">{connection.address}</span>}</td>
          <td data-label={t("models.connections.kind")}>{presetName(connection.preset)}
            {deployment && <span className="md-sub">{routeLabel(connection.route ?? "default")}</span>}
            {deployment && Object.entries(timings[JSON.stringify([connection.id, connection.address])] ?? {}).map(([route, ms]) =>
              <span key={route} className="md-sub">{t("models.network.test", { route: routeLabel(route), ms })}</span>)}
          </td>
          <td data-label={t("models.connections.region")}>{connection.region ?? "—"}</td>
          <td data-label={t("models.connections.data")}>{connection.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
          <td data-label={t("models.connections.key")}>{connection.keySet ? t("models.connections.keySet") : t("models.connections.keyNotSet")}</td>
          <td className="ad-record-status">{!connection.enabled ? <span className="ad-status not_loaded">{t("models.off")}</span>
            : !connection.health ? <span className="ad-status not_loaded">{t("models.connections.untested")}</span>
            : connection.health.ok ? <span className="ad-status" title={when(connection.health.at)}>{t("models.connections.working", { count: connection.health.models ?? connection.models })}</span>
            : <span className="md-problem"><span className="ad-status refused">{t("models.connections.failing")}</span>{connection.health.message}</span>}</td>
          <td className="md-row-actions">
            <button type="button" className="ad-button md-icon-button" disabled={!deployment || testing !== undefined} onClick={() => void test(connection)}
              aria-label={t("models.connections.testName", { name: connection.name })}><RotateCw size={16}/>{testing === connection.id ? t("models.connections.testing") : t("models.connections.test")}</button>
            <button type="button" className="ad-button md-icon" disabled={!deployment} aria-label={t("models.connections.editName", { name: connection.name })}
              title={t("models.edit")} onClick={() => { presets.reload(); setEditing(connection.id); }}><Pencil size={16}/></button>
            <button type="button" className="ad-button md-icon" disabled={!deployment} aria-label={t("models.connections.removeName", { name: connection.name })}
              title={t("models.remove")} onClick={() => setRemoving(connection)}><Trash2 size={16}/></button>
          </td>
        </tr>)}</tbody>
      </table></div>)}
    {deployment && adding && presets.answer && <AddConnection presets={presets.answer} onClose={() => setAdding(false)} onDone={reloadConnections}/>}
    {deployment && editing && <EditConnection key={editing.id + ":" + editing.version} connection={editing} preset={presets.answer?.find((preset) => preset.id === editing.preset)} onClose={() => setEditing(undefined)} onDone={reloadConnections}/>}
    {deployment && removing && <FormDialog title={t("models.connections.removeTitle", { name: removing.name })} action={t("models.remove")} onClose={() => setRemoving(undefined)}
      onSubmit={() => capability("models.connection.remove", { id: removing.id }).then(reloadConnections)}>
      <p>{t("models.connections.removeLead")}</p>
    </FormDialog>}
  </section>;
}

function AddConnection({ presets, onClose, onDone }: { presets: Preset[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [preset, setPreset] = useState(presets[0]?.id ?? "");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const [region, setRegion] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [own, setOwn] = useState(presets[0]?.private ?? false);
  const [route, setRoute] = useState("default");
  const chosen = presets.find((each) => each.id === preset);
  const parsedModels = [...new Set(modelsText.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean))];
  const missing = !chosen || (!chosen.address && !address.trim()) || (chosen.key === "required" && !key.trim());
  const addressHint = chosen?.address ?? (chosen?.id === "self-hosted" ? t("models.connections.selfHostedAddressHint") : t("models.connections.addressHint"));
  return <FormDialog title={t("models.connections.add")} action={t("models.connections.addAction")} disabled={missing || !routeChoices(chosen, route, own, address).valid} onClose={onClose}
    onSubmit={() => capability("models.connection.create", {
      preset, route, ...(name.trim() ? { name: name.trim() } : {}), ...(address.trim() ? { address: address.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}),
      ...(region.trim() ? { region: region.trim() } : {}), private: own, ...(parsedModels.length ? { models: parsedModels } : {}),
    }).then(onDone)}>
    <p>{t("models.connections.addLead")}</p>
    <label className="md-field">{t("models.connections.kind")}
      <SelectControl value={preset} onChange={(event) => {
        setPreset(event.target.value);
        setRoute("default");
        setAddress("");
        setKey("");
        setRegion("");
        setModelsText("");
        setOwn(presets.find((entry) => entry.id === event.target.value)?.private ?? false);
      }}>{presets.map((each) => <option key={each.id} value={each.id}>{each.name}</option>)}</SelectControl></label>
    {chosen && <p className="md-hint">{chosen.description}</p>}
    <label className="md-field">{t("models.name")}<input value={name} placeholder={chosen?.name} onChange={(event) => setName(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.address")}
      <input type="url" value={address} placeholder={addressHint} required={!chosen?.address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.key")}
      <input type="password" value={key} autoComplete="off" required={chosen?.key === "required"} onChange={(event) => setKey(event.target.value)}/></label>
    <p className="md-hint">{t("models.connections.keyHint")}</p>
    <NetworkRoute preset={chosen} route={route} value={setRoute} own={own} address={address}/>
    {!chosen?.address && <>
      <label className="md-field">{t("models.connections.models")}
        <input value={modelsText} placeholder={t("models.connections.modelsPlaceholder")} onChange={(event) => setModelsText(event.target.value)}/></label>
      <p className="md-hint">{t("models.connections.modelsHint")}</p>
    </>}
    <label className="md-field">{t("models.connections.region")}<input value={region} onChange={(event) => setRegion(event.target.value)}/></label>
    <label className="md-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("models.connections.private")}</label>
  </FormDialog>;
}

function EditConnection({ connection, preset, onClose, onDone }: { connection: Connection; preset?: Preset; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState(connection.name);
  const [address, setAddress] = useState(connection.address ?? "");
  const [key, setKey] = useState("");
  const [region, setRegion] = useState(connection.region ?? "");
  const [own, setOwn] = useState(connection.private);
  const [route, setRoute] = useState(connection.route ?? "default");
  const [enabled, setEnabled] = useState(connection.enabled);
  const [concurrency, setConcurrency] = useState(String(connection.limits.concurrency));
  const [perMinute, setPerMinute] = useState(connection.limits.requestsPerMinute ? String(connection.limits.requestsPerMinute) : "");
  const [seconds, setSeconds] = useState(String(Math.round(connection.limits.timeoutMs / 1000)));
  return <FormDialog title={t("models.connections.editTitle", { name: connection.name })} action={t("models.save")} onClose={onClose} onReload={onDone}
    disabled={!routeChoices(preset, route, own, address).valid} onSubmit={() => capability("models.connection.update", {
      id: connection.id, expectedVersion: connection.version, name: name.trim() || connection.name, address: address.trim() || null,
      ...(key.trim() ? { key: key.trim() } : {}), region: region.trim() || null, private: own, enabled, route,
      limits: { concurrency: Number(concurrency) || 1, timeoutMs: (Number(seconds) || 60) * 1000, ...(Number(perMinute) ? { requestsPerMinute: Number(perMinute) } : {}) },
    }).then(onDone)}>
    <label className="md-field">{t("models.name")}<input value={name} onChange={(event) => setName(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.address")}<input type="url" value={address} placeholder={preset?.address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.newKey")}<input type="password" value={key} autoComplete="off" onChange={(event) => setKey(event.target.value)}/></label>
    <p className="md-hint">{connection.keySet ? t("models.connections.keyKept") : t("models.connections.keyNotSet")}</p>
    <NetworkRoute preset={preset} route={route} value={setRoute} own={own} address={address}/>
    <label className="md-field">{t("models.connections.region")}<input value={region} onChange={(event) => setRegion(event.target.value)}/></label>
    <div className="md-fields">
      <label className="md-field">{t("models.connections.concurrency")}<input type="number" min={1} max={100} value={concurrency} onChange={(event) => setConcurrency(event.target.value)}/></label>
      <label className="md-field">{t("models.connections.perMinute")}<input type="number" min={1} value={perMinute} onChange={(event) => setPerMinute(event.target.value)}/></label>
      <label className="md-field">{t("models.connections.timeout")}<input type="number" min={1} max={600} value={seconds} onChange={(event) => setSeconds(event.target.value)}/></label>
    </div>
    <label className="md-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("models.connections.private")}</label>
    <label className="md-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("models.connections.enabled")}</label>
  </FormDialog>;
}

function ModelsTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const models = useAnswer<Model[]>("models.model.list");
  const [editing, setEditing] = useState<Model>();
  const [failure, setFailure] = useState("");
  const [turning, setTurning] = useState<Record<string, boolean>>({});
  useEffect(() => setTurning({}), [models.answer]);
  const turn = (model: Model, enabled: boolean) => {
    setFailure("");
    setTurning((current) => ({ ...current, [keyOf(model)]: enabled }));
    capability("models.model.update", { connection: model.connection, model: model.model, enabled }).then(() => { models.reload(); void refreshSession(); }).catch((error: unknown) => setFailure(refusal(error)));
  };
  const time = (at: number) => displayDate(at, locale, { timeStyle: "short" });
  return <section>
    <p className="ad-message">{t("models.models.lead")}</p>
    <Failure text={models.failure || failure}/>
    {!models.answer && !models.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {models.answer && (models.answer.length === 0 ? <p className="ad-message">{t("models.models.none")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records md-table" aria-label={t("models.tab.models")}>
        <thead><tr><th>{t("models.models.model")}</th><th>{t("models.models.connection")}</th><th>{t("models.models.can")}</th><th>{t("models.models.price")}</th>
          <th>{t("models.connections.data")}</th><th>{t("models.models.on")}</th><th><span className="ad-hidden">{t("models.actions")}</span></th></tr></thead>
        <tbody>{models.answer.map((model) => <tr key={keyOf(model)} className={model.enabled ? undefined : "md-off"}>
          <td className="ad-record-title"><strong>{model.name}</strong>{model.name !== model.model && <span className="md-sub">{model.model}</span>}
            {model.restingUntil && <span className="md-sub md-warn">{t("models.models.resting", { time: time(model.restingUntil) })}</span>}</td>
          <td data-label={t("models.models.connection")}>{model.connectionName}</td>
          <td data-label={t("models.models.can")}><span className="md-chips">{model.capabilities.map((each) => <span key={each} className="md-chip">{t(`models.capability.${each}`)}</span>)}</span>
            {model.corrected && <span className="md-sub">{t("models.models.corrected")}</span>}</td>
          <td data-label={t("models.models.price")}>{model.price ? t("models.models.priceValue", { input: displayMoney(model.price.input, "USD", { maximumFractionDigits: 10 }), output: displayMoney(model.price.output, "USD", { maximumFractionDigits: 10 }) }) : "—"}</td>
          <td data-label={t("models.connections.data")}>{model.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
          <td data-label={t("models.models.on")}><label className="ad-switch"><input type="checkbox" role="switch" checked={turning[keyOf(model)] ?? model.enabled} disabled={!deployment}
            aria-label={t("models.models.turn", { name: model.name })} onChange={(event) => turn(model, event.target.checked)}/>
            <span>{turning[keyOf(model)] ?? model.enabled ? t("models.on") : t("models.off")}</span></label></td>
          <td className="md-row-actions"><button type="button" className="ad-button md-icon" disabled={!deployment} title={t("models.edit")}
            aria-label={t("models.models.editName", { name: model.name })} onClick={() => setEditing(model)}><Pencil size={16}/></button></td>
        </tr>)}</tbody>
      </table></div>)}
    {editing && <EditModel model={editing} onClose={() => setEditing(undefined)} onDone={models.reload}/>}
  </section>;
}

function EditModel({ model, onClose, onDone }: { model: Model; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [can, setCan] = useState(new Set(model.capabilities));
  const [input, setInput] = useState(model.price ? String(model.price.input) : "");
  const [output, setOutput] = useState(model.price ? String(model.price.output) : "");
  const priced = input.trim() !== "" && output.trim() !== "";
  return <FormDialog title={t("models.models.editTitle", { name: model.name })} action={t("models.save")} onClose={onClose}
    onSubmit={() => capability("models.model.update", {
      connection: model.connection, model: model.model, capabilities: [...can],
      price: priced ? { input: Number(input), output: Number(output) } : null,
    }).then(onDone)}>
    <p>{t("models.models.editLead")}</p>
    <fieldset className="md-choices"><legend>{t("models.models.can")}</legend>
      {capabilities.map((each) => <label key={each} className="md-check"><input type="checkbox" checked={can.has(each)}
        onChange={(event) => setCan((current) => { const next = new Set(current); if (event.target.checked) next.add(each); else next.delete(each); return next; })}/>
        {t(`models.capability.${each}`)}</label>)}
    </fieldset>
    <div className="md-fields">
      <label className="md-field">{t("models.models.priceIn")}<input type="number" min={0} step="any" value={input} onChange={(event) => setInput(event.target.value)}/></label>
      <label className="md-field">{t("models.models.priceOut")}<input type="number" min={0} step="any" value={output} onChange={(event) => setOutput(event.target.value)}/></label>
    </div>
  </FormDialog>;
}

/** What a feature sends and when it runs, as chips beside its name. */
function Declared({ feature }: { feature: Feature }) {
  const t = useT();
  return <span className="md-chips md-declared">
    {feature.new && <span className="md-chip md-new">{t("models.features.new")}</span>}
    <span className="md-chip">{t(`models.features.runs.${feature.runs}`)}</span>
    <span className="md-chip">{t("models.features.sends", { what: feature.sends.map((each) => t(`models.features.send.${each}`)).join(", ") })}</span>
  </span>;
}

/** A feature's name and sentence in the reader's language: from the owning module's own catalog. */
function useFeatureText() {
  const locale = useLocale();
  const fieldOf = (feature: Pick<Feature, "translations">, field: "name" | "description") => {
    if (!feature.translations) return undefined;
    const map: Record<string, string> = {};
    for (const [tag, entry] of Object.entries(feature.translations)) if (entry[field] !== undefined) map[tag] = entry[field]!;
    return map;
  };
  return {
    name: (feature: Pick<Feature, "id" | "name" | "translations">) => pickLocalized(feature.name, fieldOf(feature, "name"), locale, `models.feature.${feature.id}.name`),
    description: (feature: Pick<Feature, "id" | "description" | "translations">) => pickLocalized(feature.description, fieldOf(feature, "description"), locale, `models.feature.${feature.id}.description`),
  };
}

/**
 * Admin › Apps › AI models › Features (decision 0054; Part R, decision 0078): every feature of every installed
 * module, off until an administrator turns it on. Each enabled use dynamically follows its model role unless
 * overridden with an optional reason; Details lets an administrator switch between following the role and overriding it.
 */
function FeaturesTab({ setUp, onSetUp, modelsConfigured }: { setUp: boolean; onSetUp: (open: boolean) => void; modelsConfigured: boolean }) {
  const t = useT();
  const refusal = useRefusal();
  const text = useFeatureText();
  const features = useAnswer<{ defaults: { kind: string; model?: Ref }[]; features: Feature[] }>("models.feature.list");
  const models = useAnswer<Model[]>("models.model.list");
  const connections = useAnswer<Connection[]>("models.connection.list");
  const [failure, setFailure] = useState("");
  const [opening, setOpening] = useState<Feature>();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [overriding, setOverriding] = useState<Record<string, { model: string; reason: string } | undefined>>({});
  // A switch shows its new position at once, until the server's answer is read again.
  const [turning, setTurning] = useState<Record<string, boolean>>({});
  useEffect(() => setTurning({}), [features.answer]);
  const enabledConnections = connections.answer ? new Set(connections.answer.filter((connection) => connection.enabled).map((connection) => connection.id)) : undefined;
  const usable = (kind: string, needs: string[] = []) => usableModels(models.answer, kind, needs, enabledConnections);
  const label = (ref: Ref) => modelLabel(models.answer, ref);
  const act = (work: Promise<unknown>) => {
    setFailure("");
    work.then(features.reload).catch((error: unknown) => { setFailure(refusal(error)); setTurning({}); features.reload(); });
  };
  const changeUse = (use: FeatureUse, fields: object) => act(capability("models.use.update", { use: use.id, expectedVersion: use.version, ...fields }));
  const list = features.answer?.features ?? [];
  const modules = [...new Set(list.map((feature) => feature.module))];
  return <section>
    <Failure text={features.failure || models.failure || failure}/>
    {!features.answer && !features.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {features.answer && <>
      <div className="md-heading">
        <p className="ad-message">{t("models.features.lead")}</p>
        {modelsConfigured && <button type="button" className="ad-button primary" onClick={() => onSetUp(true)}>{t("models.setup.open")}</button>}
      </div>
      {modelsConfigured && <div className="md-notice md-offer">
        <p>{t("models.features.rolesNotice")}</p>
        <a className="ad-button" href="#/admin/p/models.ai/roles">{t("models.features.manageRoles")}</a>
      </div>}
      {modules.length === 0 && <p className="ad-message">{t("models.features.none")}</p>}
      {modules.map((module) => <div key={module} className="ad-section">
        <h2>{t("models.uses.module", { module })}</h2>
        <div className="ad-scroll"><table className="ad-table ad-records md-table" aria-label={t("models.features.of", { module })}>
          <thead><tr><th>{t("models.features.feature")}</th><th>{t("models.uses.model")}</th><th>{t("models.features.calls")}</th><th>{t("models.uses.status")}</th><th>{t("models.models.on")}</th></tr></thead>
          <tbody>{list.filter((feature) => feature.module === module).map((feature) => {
            const on = turning[feature.id] ?? feature.enabled;
            const name = text.name(feature);
            return <Fragment key={feature.id}>
              <tr className={feature.enabled ? undefined : "md-off"} data-feature={feature.id}>
                <td className="ad-record-title"><strong>{name}</strong><span className="md-sub">{text.description(feature)}</span><Declared feature={feature}/>
                  <button type="button" className="md-link" aria-expanded={Boolean(open[feature.id])} aria-label={t("models.features.detailsOf", { feature: name })}
                    onClick={() => setOpen((current) => ({ ...current, [feature.id]: !current[feature.id] }))}>{t("models.features.details")}</button></td>
                <td data-label={t("models.uses.model")}>{feature.uses.map((use) => {
                  const roleName = t(`models.roles.${use.role}`);
                  if (use.followsRole) {
                    return <span key={use.id} className="md-use">
                      <span className="md-use-head">
                        <span className="md-badge-role">{t("models.features.followsRole", { role: roleName })}</span>
                        {use.model && <span>{label(use.model)}</span>}
                      </span>
                    </span>;
                  }
                  if (use.model) {
                    return <span key={use.id} className="md-use">
                      <span className="md-use-head">
                        <span className="md-badge-override">{t("models.features.overridesRole")}</span>
                        <span>{label(use.model)}</span>
                      </span>
                      {use.overrideReason && <span className="md-sub">{use.overrideReason}</span>}
                    </span>;
                  }
                  if (use.proposal && use.proposalFollowsRole) {
                    return <span key={use.id} className="md-use">{t("models.features.proposedFollows", { role: roleName, model: label(use.proposal) })}</span>;
                  }
                  return <span key={use.id} className="md-use">{use.proposal ? t("models.features.proposed", { model: label(use.proposal) }) : t("models.features.noProposal")}</span>;
                })}</td>
                <td data-label={t("models.features.calls")}>{t("models.features.callsValue", { count: feature.calls })}</td>
                <td data-label={t("models.uses.status")}>{feature.withheld ? <span className="md-problem"><span className="ad-status not_loaded">{t("models.features.withheld")}</span>{t("models.features.withheldWhy")}</span>
                  : !feature.enabled ? <span className="ad-status not_loaded">{t("models.off")}</span>
                  : feature.setupIssue ? <span className="md-problem">{feature.setupIssue}</span>
                  : feature.availability.state === "ready" ? <span className="ad-status">{t("models.features.ready")}</span>
                  : <span className="md-problem"><span className="ad-status refused">{t(`models.state.${feature.availability.state}`)}</span>{feature.availability.reason}</span>}</td>
                <td data-label={t("models.models.on")}><label className="ad-switch"><input type="checkbox" role="switch" checked={on} disabled={feature.withheld || turning[feature.id] !== undefined}
                  aria-label={t("models.features.turn", { feature: name })}
                  onChange={(event) => {
                    if (event.target.checked) { setOpening(feature); return; }
                    setTurning((current) => ({ ...current, [feature.id]: false }));
                    act(capability("models.feature.disable", { feature: feature.id, expectedVersion: feature.version }));
                  }}/>
                  <span>{on ? t("models.on") : t("models.off")}</span></label></td>
              </tr>
              {open[feature.id] && feature.uses.map((use) => {
                const roleName = t(`models.roles.${use.role}`);
                const draft = overriding[use.id];
                const options = usable(use.kind, use.needs);
                return <tr key={use.id} className={`md-use-row${use.enabled ? "" : " md-off"}`} data-use={use.id}>
                  <td className="ad-record-title"><span className="md-indent"><strong>{use.label}</strong><span className="md-sub">{use.description}</span>
                    <span className="md-sub"><code className="ad-code">{use.id}</code> · {roleName}</span></span></td>
                  <td data-label={t("models.uses.model")}>
                    <div className="md-override-controls">
                      {draft ? <div className="md-override-form">
                        <label className="md-field">{t("models.uses.modelOf", { use: use.label })}
                          <SelectControl className="ad-input md-select" aria-label={t("models.uses.modelOf", { use: use.label })}
                            value={draft.model} onChange={(event) => setOverriding((current) => ({ ...current, [use.id]: { ...draft, model: event.target.value } }))}>
                            <option value="">{t("models.features.choose")}</option>
                            {options.map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
                          </SelectControl>
                        </label>
                        <label className="md-field">{t("models.features.overrideReason")}
                          <input className="ad-input" value={draft.reason} placeholder={t("models.features.overrideReasonPlaceholder")}
                            onChange={(event) => setOverriding((current) => ({ ...current, [use.id]: { ...draft, reason: event.target.value } }))}/>
                        </label>
                        <div className="md-override-actions">
                          <button type="button" className="ad-button primary" disabled={!refOf(draft.model)} onClick={() => {
                            const ref = refOf(draft.model);
                            if (!ref) return;
                            setOverriding((current) => ({ ...current, [use.id]: undefined }));
                            changeUse(use, {
                              followsRole: false,
                              model: ref,
                              overrideReason: draft.reason.trim() ? draft.reason.trim() : null,
                            });
                          }}>{t("models.features.saveOverride")}</button>
                          <button type="button" className="ad-button" onClick={() => setOverriding((current) => ({ ...current, [use.id]: undefined }))}>{t("models.cancel")}</button>
                        </div>
                      </div> : use.followsRole ? <>
                        <div className="md-use-head">
                          <span className="md-badge-role">{t("models.features.followsRole", { role: roleName })}</span>
                          {use.model && <span>{label(use.model)}</span>}
                        </div>
                        <button type="button" className="ad-button" aria-label={t("models.features.overrideUse", { use: use.label })}
                          onClick={() => setOverriding((current) => ({ ...current, [use.id]: { model: use.model ? keyOf(use.model) : (options[0] ? keyOf(options[0]) : ""), reason: "" } }))}>
                          {t("models.features.override")}
                        </button>
                      </> : <>
                        {use.model && <>
                          <div className="md-use-head">
                            <span className="md-badge-override">{t("models.features.overridesRole")}</span>
                            <span>{label(use.model)}</span>
                          </div>
                          {(use.overrideBy || use.overrideReason) && <span className="md-sub">
                            {use.overrideBy && use.overrideReason
                              ? t("models.features.overrideMeta", { who: use.overrideBy, reason: use.overrideReason })
                              : use.overrideBy
                                ? t("models.features.overrideMetaBy", { who: use.overrideBy })
                                : use.overrideReason}
                          </span>}
                        </>}
                        <div className="md-override-actions">
                          <button type="button" className="ad-button" aria-label={t("models.features.followRoleUse", { use: use.label })}
                            onClick={() => changeUse(use, { followsRole: true })}>
                            {t("models.features.followRole")}
                          </button>
                          <button type="button" className="ad-button" aria-label={t("models.features.overrideUse", { use: use.label })}
                            onClick={() => setOverriding((current) => ({ ...current, [use.id]: { model: use.model ? keyOf(use.model) : (options[0] ? keyOf(options[0]) : ""), reason: use.overrideReason ?? "" } }))}>
                            {t("models.features.override")}
                          </button>
                        </div>
                      </>}
                      <Fallbacks use={use} options={options} label={label} onChange={(fallbacks) => changeUse(use, { fallbacks })}/>
                    </div>
                  </td>
                  <td/>
                  <td data-label={t("models.uses.status")}>{use.availability.state === "ready" ? <span className="ad-status">{t("models.features.ready")}</span>
                    : <span className="md-problem"><span className={`ad-status ${use.availability.state === "not_enabled" ? "not_loaded" : "refused"}`}>{t(`models.state.${use.availability.state}`)}</span>{use.availability.reason}</span>}</td>
                  <td data-label={t("models.models.on")}><label className="ad-switch"><input type="checkbox" role="switch" checked={use.enabled} aria-label={t("models.uses.turn", { use: use.label })}
                    onChange={(event) => changeUse(use, { enabled: event.target.checked })}/>
                    <span>{use.enabled ? t("models.on") : t("models.off")}</span></label></td>
                </tr>;
              })}
            </Fragment>;
          })}</tbody>
        </table></div>
      </div>)}
      {opening && <TurnOn feature={opening} usable={usable} label={label} onClose={() => setOpening(undefined)} onDone={features.reload}/>}
      {modelsConfigured && setUp && <QuickSetUp onClose={() => onSetUp(false)} onDone={features.reload}/>}
    </>}
  </section>;
}

/** Turning a feature on: what it sends and when it runs, proposing "follows <role>" dynamically by default (decision 0078). */
function TurnOn({ feature, usable, label, onClose, onDone }: {
  feature: Feature; usable: (kind: string, needs?: string[]) => Model[]; label: (ref: Ref) => string; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const text = useFeatureText();
  const live = feature.uses.filter((use) => use.enabled);
  const [chosen, setChosen] = useState<Record<string, string>>(() => Object.fromEntries(live.map((use) => [
    use.id,
    use.proposalFollowsRole && use.proposal ? FOLLOW_ROLE : use.proposal ? keyOf(use.proposal) : "",
  ])));
  const [reasons, setReasons] = useState<Record<string, string>>(() => Object.fromEntries(live.map((use) => [use.id, use.overrideReason ?? ""])));
  const missing = live.some((use) => !chosen[use.id]);
  return <FormDialog title={t("models.features.turnOnTitle", { feature: text.name(feature) })} action={t("models.features.turnOn")} disabled={missing} onClose={onClose} onReload={onDone}
    onSubmit={() => capability("models.feature.enable", {
      feature: feature.id,
      expectedVersion: feature.version,
      uses: live.map((use) => chosen[use.id] === FOLLOW_ROLE
        ? { use: use.id, followsRole: true }
        : {
          use: use.id,
          followsRole: false,
          model: refOf(chosen[use.id]),
          ...(reasons[use.id]?.trim() ? { overrideReason: reasons[use.id].trim() } : {}),
        }),
    }).then(onDone)}>
    <p>{text.description(feature)}</p>
    <p className="md-hint">{t(`models.features.runs.${feature.runs}.about`)} {t("models.features.sends", { what: feature.sends.map((each) => t(`models.features.send.${each}`)).join(", ") })}</p>
    {live.map((use) => {
      const roleName = t(`models.roles.${use.role}`);
      const isOverride = Boolean(chosen[use.id] && chosen[use.id] !== FOLLOW_ROLE);
      return <div key={use.id}>
        <label className="md-field">{t("models.uses.modelOf", { use: use.label })}
          <SelectControl value={chosen[use.id]} onChange={(event) => setChosen((current) => ({ ...current, [use.id]: event.target.value }))}>
            {use.proposalFollowsRole && use.proposal
              ? <option value={FOLLOW_ROLE}>{t("models.features.followOption", { role: roleName, model: label(use.proposal) })}</option>
              : <option value="">{t("models.features.choose")}</option>}
            {usable(use.kind, use.needs).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
          </SelectControl>
          {use.proposal && <span className="md-sub">{t("models.features.proposalWhy")}</span>}
        </label>
        {isOverride && <label className="md-field">{t("models.features.overrideReason")}
          <input value={reasons[use.id] ?? ""} placeholder={t("models.features.overrideReasonPlaceholder")}
            onChange={(event) => setReasons((current) => ({ ...current, [use.id]: event.target.value }))}/>
        </label>}
      </div>;
    })}
    {missing && <p className="md-hint">{t("models.features.needsModel")}</p>}
  </FormDialog>;
}

/**
 * The quick set-up (decision 0054 point 4, updated for Part R / decision 0078):
 * Step 1 sets the organization's model roles (turning nothing on); Step 2 chooses which features to turn on
 * following those roles.
 */
function QuickSetUp({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const text = useFeatureText();
  const refusal = useRefusal();
  const roles = useAnswer<{ roles: RoleView[] }>("models.role.list");
  const models = useAnswer<Model[]>("models.model.list");
  const connections = useAnswer<Connection[]>("models.connection.list");
  const features = useAnswer<{ features: Feature[] }>("models.feature.list");
  const [step, setStep] = useState<"roles" | "features">("roles");
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>();
  const [currentRoles, setCurrentRoles] = useState<RoleView[]>();
  const [step2Features, setStep2Features] = useState<Feature[]>();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  const activeRoles = currentRoles ?? roles.answer?.roles;
  const enabledConnections = connections.answer ? new Set(connections.answer.filter((connection) => connection.enabled).map((connection) => connection.id)) : undefined;

  useEffect(() => {
    if (roles.answer && roleDraft === undefined) {
      setRoleDraft(Object.fromEntries(roles.answer.roles.map((entry) => [entry.role, entry.model ? keyOf(entry.model) : ""])));
    }
  }, [roles.answer, roleDraft]);

  const label = (ref: Ref) => modelLabel(models.answer, ref);

  const chatDraftRef = roleDraft?.chat ? refOf(roleDraft.chat) : null;
  const chatDraftModel = chatDraftRef ? models.answer?.find((entry) => same(entry, chatDraftRef)) : undefined;
  const hideVision = Boolean(
    chatDraftModel?.capabilities.includes("images-in")
    && (!roleDraft?.vision || roleDraft.vision === roleDraft.chat),
  );
  const visibleRoles = (activeRoles ?? []).filter((entry) => !(entry.role === "vision" && hideVision));

  async function saveRolesAndContinue(event: FormEvent) {
    event.preventDefault();
    if (busy || !activeRoles || !roleDraft) return;
    setBusy(true);
    setFailure("");
    let savedAny = false;
    try {
      for (const entry of activeRoles) {
        if (entry.role === "vision" && hideVision) continue;
        const chosenKey = roleDraft[entry.role] ?? "";
        const currentKey = entry.model ? keyOf(entry.model) : "";
        const needsOrgSave = chosenKey !== currentKey || (chosenKey !== "" && entry.source !== "organization");
        if (!needsOrgSave) continue;
        await capability("models.role.update", {
          role: entry.role,
          expectedVersion: entry.version,
          model: refOf(chosenKey),
        });
        savedAny = true;
      }
      const [freshRoles, freshFeatures] = await Promise.all([
        capability<{ roles: RoleView[] }>("models.role.list", {}),
        capability<{ features: Feature[] }>("models.feature.list", {}),
      ]);
      setCurrentRoles(freshRoles.roles);
      setStep2Features(freshFeatures.features);
      setTicked(new Set(freshFeatures.features.filter((feature) => !feature.enabled && feature.proposed && feature.runs === "asked" && ready(feature)).map((feature) => feature.id)));
      setStep("features");
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      if (savedAny) {
        capability<{ roles: RoleView[] }>("models.role.list", {})
          .then((fresh) => setCurrentRoles(fresh.roles))
          .catch(() => roles.reload());
      }
      setBusy(false);
    }
  }

  async function confirmFeatures(event: FormEvent) {
    event.preventDefault();
    if (busy || ticked.size === 0) return;
    setBusy(true);
    setFailure("");
    try {
      await capability("models.setup.confirm", { features: [...ticked] });
      onDone();
      onClose();
    } catch (error) {
      setFailure(refusal(error));
      setBusy(false);
    }
  }

  const choosable = (step2Features ?? features.answer?.features ?? []).filter((feature) => !feature.enabled);
  const readyOnDemand = choosable.filter((feature) => ready(feature) && feature.runs === "asked");
  const readyBackground = choosable.filter((feature) => ready(feature) && feature.runs === "itself");
  const readyTotal = readyOnDemand.length + readyBackground.length;
  const unavailable = choosable.filter((feature) => !ready(feature));
  const missing = missingSelection(choosable, ticked);
  const selectGroup = (items: Feature[]) => setTicked((current) => {
    const next = new Set(current);
    for (const item of items) next.add(item.id);
    return next;
  });
  const clearGroup = (items: Feature[]) => setTicked((current) => {
    const next = new Set(current);
    for (const item of items) next.delete(item.id);
    return next;
  });
  const renderReadyItem = (feature: Feature) => {
    const name = text.name(feature);
    const firstUse = feature.uses.find((use) => use.enabled && use.proposal);
    const model = firstUse?.proposal;
    const roleName = firstUse ? t(`models.roles.${firstUse.role}`) : "";
    return <li key={feature.id}>
      <label className="md-check"><input type="checkbox" checked={ticked.has(feature.id)}
        onChange={(event) => setTicked((current) => { const next = new Set(current); if (event.target.checked) next.add(feature.id); else next.delete(feature.id); return next; })}/>
        <span><strong>{name}</strong><span className="md-sub">{model && firstUse?.proposalFollowsRole
          ? t("models.setup.features.followsRole", { role: roleName, model: label(model) })
          : model
            ? t("models.features.proposed", { model: label(model) })
            : ""}</span>
          <Declared feature={feature}/></span></label>
    </li>;
  };

  return <Modal className="file-dialog md-dialog" labelledBy="md-dialog-title" onClose={onClose}>
    {step === "roles" ? <form onSubmit={(event) => void saveRolesAndContinue(event)}>
      <h2 id="md-dialog-title">{t("models.setup.title")}</h2>
      <p className="md-step-indicator">{t("models.setup.stepRoles")}</p>
      <p>{t("models.setup.rolesLead")}</p>
      {(!activeRoles || !models.answer || !roleDraft) && !roles.failure && !models.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
      {(roles.failure || models.failure || connections.failure || failure) && <p className="error" role="alert">{roles.failure || models.failure || connections.failure || failure}</p>}
      {roleDraft && <div className="md-setup-roles">
        {visibleRoles.map((entry) => {
          const roleName = t(`models.roles.${entry.role}`);
          const options = usableModels(models.answer, entry.role, [], enabledConnections);
          return <label key={entry.role} className="md-field">
            {roleName}
            <SelectControl aria-label={roleName} value={roleDraft[entry.role] ?? ""}
              onChange={(event) => setRoleDraft((current) => ({ ...current, [entry.role]: event.target.value }))}>
              <option value="">{t("models.roles.unset")}</option>
              {options.map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
            </SelectControl>
          </label>;
        })}
      </div>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("models.cancel")}</button>
        <button className="text-button" disabled={busy || !roleDraft}>{t("models.setup.nextFeatures")}</button>
      </div>
    </form> : <form onSubmit={(event) => void confirmFeatures(event)}>
      <h2 id="md-dialog-title">{t("models.setup.title")}</h2>
      <p className="md-step-indicator">{t("models.setup.stepFeatures")}</p>
      <p>{t("models.setup.lead")}</p>
      {(features.failure || failure) && <p className="error" role="alert">{features.failure || failure}</p>}
      {choosable.length === 0 && <p className="md-hint">{t("models.setup.allOn")}</p>}
      {setupIssues(unavailable).map(issue => <p key={issue} className="md-optional-callout" role="status">{issue}</p>)}
      {readyTotal > 0 && <div className="md-batch-bar">
        <div className="md-batch-actions">
          <button type="button" className="md-batch-button" onClick={() => setTicked(new Set(readyOnDemand.filter((feature) => feature.proposed).map((feature) => feature.id)))}>
            {t("models.setup.features.batchRecommended")}
          </button>
          <button type="button" className="md-batch-button" onClick={() => setTicked(new Set(readyOnDemand.map((feature) => feature.id)))}>
            {t("models.setup.features.batchAllOnDemand")}
          </button>
          <button type="button" className="md-batch-button" onClick={() => setTicked(new Set())}>
            {t("models.setup.features.batchClearAll")}
          </button>
        </div>
        <span className="md-batch-count">{t("models.setup.features.selectedCount", { selected: ticked.size, ready: readyTotal })}</span>
      </div>}
      <div className="md-setup-group-scroll" aria-label={t("models.setup.title")}>
        {readyOnDemand.length > 0 && <section className="md-feature-group">
          <div className="md-feature-group-head">
            <h3>{t("models.setup.features.groupOnDemand")}</h3>
            <div className="md-feature-group-actions">
              <button type="button" className="md-link" aria-label={t("models.setup.features.selectAllGroup", { group: t("models.setup.features.groupOnDemand") })} onClick={() => selectGroup(readyOnDemand)}>{t("models.setup.features.selectAll")}</button>
              <button type="button" className="md-link" aria-label={t("models.setup.features.clearGroup", { group: t("models.setup.features.groupOnDemand") })} onClick={() => clearGroup(readyOnDemand)}>{t("models.setup.features.clear")}</button>
            </div>
          </div>
          <ul className="md-setup">{readyOnDemand.map(renderReadyItem)}</ul>
        </section>}
        {readyBackground.length > 0 && <section className="md-feature-group">
          <div className="md-feature-group-head">
            <h3>{t("models.setup.features.groupBackground")}</h3>
            <div className="md-feature-group-actions">
              <button type="button" className="md-link" aria-label={t("models.setup.features.selectAllGroup", { group: t("models.setup.features.groupBackground") })} onClick={() => selectGroup(readyBackground)}>{t("models.setup.features.selectAll")}</button>
              <button type="button" className="md-link" aria-label={t("models.setup.features.clearGroup", { group: t("models.setup.features.groupBackground") })} onClick={() => clearGroup(readyBackground)}>{t("models.setup.features.clear")}</button>
            </div>
          </div>
          <ul className="md-setup">{readyBackground.map(renderReadyItem)}</ul>
        </section>}
        {unavailable.length > 0 && <details className="setup-fold">
          <summary>{t("models.setup.features.unavailableSummary", { count: unavailable.length })}</summary>
          <ul className="md-setup md-unavailable-list">{unavailable.map((feature) => {
            const name = text.name(feature);
            return <li key={feature.id}>
              <label className="md-check"><input type="checkbox" checked={false} disabled/>
                <span><strong>{name}</strong><span className="md-sub">{feature.withheld ? t("models.features.withheldWhy") : feature.setupIssue ?? t("models.setup.noProposal")}</span>
                  <Declared feature={feature}/></span></label>
            </li>;
          })}</ul>
        </details>}
      </div>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("models.cancel")}</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => { setFailure(""); setStep("roles"); }}>{t("models.setup.backRoles")}</button>
        {missing && <p role="status">{t("models.setup.features.alsoSelect", { feature: text.name(missing) })}</p>}
        <button className="text-button" disabled={busy || Boolean(missing) || ticked.size === 0}>{t("models.setup.confirm")}</button>
      </div>
    </form>}
  </Modal>;
}

/** The features that came with a module installed or an upgrade, told to the organization's administrators once. */
function NewFeatures() {
  const t = useT();
  const text = useFeatureText();
  const features = useAnswer<{ features: Feature[] }>("models.feature.list");
  const [gone, setGone] = useState(false);
  const fresh = (features.answer?.features ?? []).filter((feature) => feature.new);
  if (gone || fresh.length === 0) return null;
  return <div className="md-notice" role="status">
    <p>{t("models.features.arrived", { count: fresh.length, names: fresh.map((feature) => text.name(feature)).join(", ") })}</p>
    <a className="md-notice-link" href="#/admin/p/models.ai/features">{t("models.features.review")}</a>
    <button type="button" className="text-button" onClick={() => { setGone(true); void capability("models.feature.acknowledge", {}).catch(() => setGone(false)); }}>{t("models.features.gotIt")}</button>
  </div>;
}

function Fallbacks({ use, options, label, onChange }: { use: Pick<Use, "label" | "model" | "fallbacks">; options: Model[]; label: (ref: Ref) => string; onChange: (fallbacks: Ref[]) => void }) {
  const t = useT();
  const left = options.filter((model) => !use.fallbacks.some((ref) => same(ref, model)) && !same(model, use.model));
  return <div className="md-fallbacks">
    {use.fallbacks.length > 0 && <ol>{use.fallbacks.map((ref) => <li key={keyOf(ref)}>{label(ref)}
      <button type="button" className="md-unlink" aria-label={t("models.uses.removeFallback", { model: label(ref) })} title={t("models.remove")}
        onClick={() => onChange(use.fallbacks.filter((each) => !same(each, ref)))}><X size={14}/></button></li>)}</ol>}
    {left.length > 0 && <SelectControl className="ad-input md-select" aria-label={t("models.uses.addFallback", { use: use.label })} value=""
      onChange={(event) => { const ref = refOf(event.target.value); if (ref) onChange([...use.fallbacks, ref]); }}>
      <option value="">{t("models.uses.add")}</option>
      {left.map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
    </SelectControl>}
  </div>;
}

function UsageTab() {
  const t = useT();
  const locale = useLocale();
  const [outcome, setOutcome] = useState("");
  const [meter, setMeter] = useState("");
  const [shown, setShown] = useState<Usage[]>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");
  const pass = useRef(0);
  const load = useCallback(async (last?: Usage) => {
    const request = ++pass.current;
    setLoading(true);
    setFailure("");
    if (!last) { setShown(undefined); setHasMore(false); }
    try {
      const page = await capability<Usage[]>("models.usage.list", {
        ...(outcome ? { outcome } : {}), ...(meter ? { meter } : {}), ...(last ? { before: last.at, beforeId: last.id } : {}), limit: 50,
      });
      if (request !== pass.current) return;
      setShown((previous) => last ? [...previous ?? [], ...page] : page);
      setHasMore(page.length === 50);
    } catch (error) {
      if (request === pass.current) setFailure(errorText(error));
    } finally {
      if (request === pass.current) setLoading(false);
    }
  }, [outcome, meter]);
  useEffect(() => { void load(); return () => { pass.current++; }; }, [load]);
  const when = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "medium" });
  const number = (value: number | undefined) => value === undefined ? "—" : displayNumber(value);
  const cost = (micros: number | undefined) => micros === undefined ? "—" : displayMoney(micros / 1e6, "USD", { maximumFractionDigits: 6 });
  return <section>
    <div className="ad-filters">
      <SelectControl className="ad-input" aria-label={t("models.usage.outcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
        <option value="">{t("models.usage.every")}</option>
        {["done", "failed", "rate_limited", "timeout", "waited", "cancelled"].map((each) => <option key={each} value={each}>{t(`models.outcome.${each}`)}</option>)}
      </SelectControl>
      <SelectControl className="ad-input" aria-label={t("models.usage.meter")} value={meter} onChange={(event) => setMeter(event.target.value)}>
        <option value="">{t("models.usage.everyMeter")}</option>
        {meters.map((each) => <option key={each} value={each}>{t(`models.meter.${each}`)}</option>)}
      </SelectControl>
      <button type="button" className="ad-button" onClick={() => void load()}>{t("models.usage.refresh")}</button>
    </div>
    <p className="md-hint">{t("models.usage.lead")}</p>
    <p className="md-hint">{t("models.usage.outside")}</p>
    <Failure text={failure}/>
    {!shown && !failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {shown && (shown.length === 0 ? <p className="ad-message">{t("models.usage.none")}</p>
      : <div className="ad-scroll"><table className="ad-table ad-records md-table" aria-label={t("models.tab.usage")}>
        <thead><tr><th>{t("models.usage.when")}</th><th>{t("models.uses.use")}</th><th>{t("models.usage.who")}</th><th>{t("models.usage.meter")}</th><th>{t("models.models.model")}</th>
          <th>{t("models.usage.tokens")}</th><th>{t("models.usage.cost")}</th><th>{t("models.usage.time")}</th><th>{t("models.usage.outcome")}</th></tr></thead>
        <tbody>{shown.map((entry) => <tr key={entry.id}>
          <td className="ad-record-title">{when(entry.at)}</td>
          <td data-label={t("models.uses.use")}><code className="ad-code">{entry.use}</code>{entry.attempt > 0 && <span className="md-sub">{t("models.usage.fallback", { count: entry.attempt })}</span>}</td>
          <td data-label={t("models.usage.who")}>{entry.actor.name}</td>
          <td data-label={t("models.usage.meter")}>{t(`models.meter.${entry.meter}`)}
            {entry.place && <span className="md-sub">{entry.place.id}</span>}
            {entry.app && <span className="md-sub">{t("models.usage.through", { app: entry.app.name })}</span>}</td>
          <td data-label={t("models.models.model")}>{entry.model}<span className="md-sub">{entry.connectionName ?? entry.connection}</span></td>
          <td data-label={t("models.usage.tokens")}>{t("models.usage.tokensValue", { input: number(entry.inputTokens), output: number(entry.outputTokens) })}</td>
          <td data-label={t("models.usage.cost")}>{cost(entry.costMicros)}</td>
          <td data-label={t("models.usage.time")}>{t("models.usage.seconds", { seconds: (entry.durationMs / 1000).toFixed(1) })}</td>
          <td className="ad-record-status"><span className={`ad-status ${entry.outcome === "done" ? "" : entry.outcome === "waited" || entry.outcome === "rate_limited" ? "task-waiting" : "refused"}`}>{t(`models.outcome.${entry.outcome}`)}</span>
            {entry.detail && <span className="md-sub">{entry.detail}</span>}</td>
        </tr>)}</tbody>
      </table></div>)}
    {hasMore && shown && <button type="button" className="ad-button ad-more" disabled={loading} onClick={() => void load(shown.at(-1))}>{t("models.usage.more")}</button>}
  </section>;
}

interface PolicySetting { key: string; value?: unknown; source: string; locked?: { by: string; reason: string }; version: number }
interface Policy {
  settings: PolicySetting[];
  budget: { month: number; spentMicros: number; meters: Record<Meter, number>; limitMicros?: number; personLimitMicros?: number; state: "ok" | "warning" | "reached"; warnPercent: number; interactive: "refuse" | "warn" };
  models: (Ref & { name: string; connectionName: string; private: boolean; enabled: boolean; allowed: boolean })[];
  dataKinds: string[];
}
/** The policy's settings by the last part of their keys, as models.policy.get lists them. */
const policy = {
  allowed: "allowedModels", personal: "personalChoice", privateData: "privateData", limit: "monthlyLimit", quota: "personMonthlyLimit", warn: "warnPercent", interactive: "interactive",
  ownWork: "ownWorkMonthlyLimit", conversations: "conversationMonthlyLimit", meeting: "meetingLimit", space: "spaceMonthlyLimit", replay: "replay", traceRetention: "retentionDays",
} as const;
const monthlyAmounts = [[policy.limit, "models.policies.limit"], [policy.quota, "models.policies.quota"],
  [policy.ownWork, "models.policies.ownWorkLimit"], [policy.conversations, "models.policies.conversationLimit"],
  [policy.meeting, "models.policies.meetingLimit"], [policy.space, "models.policies.spaceLimit"],
  [policy.replay, "models.policies.replayLimit"]] as const;
const allowanceFields = [
  ["docStyleImitation", "models.policies.allowance.docStyleImitation"],
  ["imageGeneration", "models.policies.allowance.imageGeneration"],
  ["presentationGeneration", "models.policies.allowance.presentationGeneration"],
  ["sheetGeneration", "models.policies.allowance.sheetGeneration"],
  ["sheetCanvas", "models.policies.allowance.sheetCanvas"],
  ["pdfSpokenSummary", "models.policies.allowance.pdfSpokenSummary"],
  ["driveOrganize", "models.policies.allowance.driveOrganize"],
] as const;

/**
 * The organization's policy (A2): the models allowed, whether people choose their own, the data kept on the
 * company's own servers, and the budgets with what was spent this month. Each part is a setting, changed with
 * Admin's capability for settings against the version the policy was read at; a locked one is shown with the reason.
 */
function PoliciesTab({ canEdit }: { canEdit: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const read = useAnswer<Policy>("models.policy.get");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [budget, setBudget] = useState<Record<string, string>>({});
  const [allowances, setAllowances] = useState<Record<string, string>>({});
  const [traceRetentionDays, setTraceRetentionDays] = useState("");
  const setting = (name: string) => read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`));
  useEffect(() => {
    const value = (name: string) => { const found = read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`))?.value; return found === undefined ? "" : String(found); };
    setBudget({ ...Object.fromEntries(monthlyAmounts.map(([name]) => [name, value(name)])), [policy.warn]: value(policy.warn), [policy.interactive]: value(policy.interactive) || "warn" });
    setAllowances(Object.fromEntries(allowanceFields.map(([name]) => [name, value(name)])));
    setTraceRetentionDays(value(policy.traceRetention));
  }, [read.answer]);
  /** Saves settings one after the other, each against the version read; then reads the policy again. */
  async function save(changes: { key: string; value: unknown }[]) {
    setBusy(true);
    setFailure("");
    try {
      for (const { key: name, value } of changes) {
        const current = setting(name);
        if (!current) continue;
        await capability("admin.setting.change", { key: current.key, expectedVersion: current.version, ...(value === undefined ? {} : { value }) });
      }
    } catch (error) { setFailure(refusal(error)); }
    setBusy(false);
    read.reload();
  }
  const money = (micros: number) => displayMoney(micros / 1e6, "USD");
  const month = (at: number) => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(at);
  const locked = (key: string) => setting(key)?.locked;
  const Lock = ({ name }: { name: string }) => { const lock = locked(name); return lock ? <p className="md-hint">{t("models.policies.locked", { reason: lock.reason })}</p> : null; };
  if (!read.answer) return <section>{read.failure ? <Failure text={read.failure}/> : <p className="ad-message" role="status">{t("models.loading")}</p>}</section>;
  const { budget: spent, models, dataKinds } = read.answer;
  const allowedList = setting(policy.allowed)?.value as string[] | undefined;
  const limited = allowedList !== undefined;
  const allowed = new Set(models.filter((model) => model.allowed).map(keyOf));
  const kept = new Set((setting(policy.privateData)?.value as string[] | undefined) ?? []);
  const personal = setting(policy.personal)?.value !== false;
  const amount = (key: string) => budget[key]?.trim() ? Number(budget[key]) : undefined;
  const allowanceAmount = (key: string) => allowances[key]?.trim() ? Number(allowances[key]) : undefined;
  return <section>
    <p className="ad-lead">{t("models.policies.lead")}</p>
    <Failure text={failure}/>

    <div className="ad-section">
      <h2 id="md-policy-models">{t("models.policies.models")}</h2>
      <p className="md-hint">{t("models.policies.modelsLead")}</p>
      <label className="md-check"><input type="checkbox" checked={limited} disabled={!canEdit || busy || Boolean(locked(policy.allowed))}
        onChange={(event) => void save([{ key: policy.allowed, value: event.target.checked ? models.map(keyOf) : undefined }])}/>{t("models.policies.limitModels")}</label>
      <Lock name={policy.allowed}/>
      {models.length === 0 ? <p className="ad-message">{t("models.models.none")}</p>
        : <div className="ad-scroll"><table className="ad-table ad-records md-table md-policies-models" aria-labelledby="md-policy-models">
          <thead><tr><th>{t("models.models.model")}</th><th>{t("models.models.connection")}</th><th>{t("models.connections.data")}</th><th>{t("models.policies.allowed")}</th></tr></thead>
          <tbody>{models.map((model) => <tr key={keyOf(model)} className={model.enabled ? undefined : "md-off"}>
            <td className="ad-record-title"><strong>{model.name}</strong>{model.name !== model.model && <span className="md-sub">{model.model}</span>}</td>
            <td data-label={t("models.models.connection")}>{model.connectionName}</td>
            <td data-label={t("models.connections.data")}>{model.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
            <td data-label={t("models.policies.allowed")}><label className="ad-switch"><input type="checkbox" role="switch" checked={allowed.has(keyOf(model))} disabled={!canEdit || busy || !limited || Boolean(locked(policy.allowed))}
              aria-label={t("models.policies.allow", { name: model.name, connection: model.connectionName })}
              onChange={(event) => void save([{ key: policy.allowed, value: models.map(keyOf).filter((each) => each === keyOf(model) ? event.target.checked : allowed.has(each)) }])}/>
              <span>{allowed.has(keyOf(model)) ? t("models.policies.yes") : t("models.policies.no")}</span></label></td>
          </tr>)}</tbody>
        </table></div>}
      <label className="md-check"><input type="checkbox" checked={personal} disabled={!canEdit || busy || Boolean(locked(policy.personal))}
        onChange={(event) => void save([{ key: policy.personal, value: event.target.checked }])}/>{t("models.policies.personal")}</label>
      <p className="md-hint">{t("models.policies.personalLead")}</p>
      <Lock name={policy.personal}/>
    </div>

    <div className="ad-section">
      <h2>{t("models.policies.data")}</h2>
      <p className="md-hint">{t("models.policies.dataLead")}</p>
      <fieldset className="md-choices"><legend>{t("models.policies.dataKinds")}</legend>
        {dataKinds.map((kind) => <label key={kind} className="md-check"><input type="checkbox" checked={kept.has(kind)} disabled={!canEdit || busy || Boolean(locked(policy.privateData))}
          onChange={(event) => { const next = dataKinds.filter((each) => each === kind ? event.target.checked : kept.has(each)); void save([{ key: policy.privateData, value: next.length ? next : undefined }]); }}/>
          {t(`models.data.${kind}`)}</label>)}
      </fieldset>
      <Lock name={policy.privateData}/>
      <p className="md-hint">{t("models.policies.regions")}</p>
    </div>

    <div className="ad-section">
      <h2>{t("models.policies.budget")}</h2>
      <p className="ad-message" role="status">{spent.limitMicros === undefined
        ? t("models.policies.spentNoLimit", { spent: money(spent.spentMicros), month: month(spent.month) })
        : t("models.policies.spent", { spent: money(spent.spentMicros), limit: money(spent.limitMicros), month: month(spent.month) })}
        {spent.state !== "ok" && <span className={`ad-status ${spent.state === "reached" ? "refused" : "task-waiting"} md-state`}>{t(`models.policies.state.${spent.state}`)}</span>}</p>
      {/* The inside agents' lines apart from the workspace's services; every line counts against the budget (AGP-073). */}
      <table className="ad-table md-table md-meters" aria-label={t("models.policies.byMeter")}>
        <tbody>{meters.map((line) => <tr key={line}><th scope="row">{t(`models.meter.${line}`)}</th><td>{money(spent.meters[line] ?? 0)}</td></tr>)}</tbody>
      </table>
      <form onSubmit={(event) => {
        event.preventDefault();
        const traceRetVal = traceRetentionDays.trim() ? Math.round(Number(traceRetentionDays)) : undefined;
        void save([
          ...monthlyAmounts.map(([key]) => ({ key, value: amount(key) })),
          { key: policy.warn, value: amount(policy.warn) }, { key: policy.interactive, value: budget[policy.interactive] },
          { key: policy.traceRetention, value: traceRetVal },
          ...allowanceFields.map(([key]) => ({ key, value: allowanceAmount(key) })),
        ].filter(({ key, value }) => (setting(key)?.value ?? undefined) !== value && !locked(key)));
      }}>
        <div className="md-fields md-budget">
          {monthlyAmounts.map(([name, label]) => <label key={name} className="md-field">{t(label)}<input type="number" min={0} step="any"
            disabled={!canEdit || busy || Boolean(locked(name))} value={budget[name] ?? ""} placeholder={t("models.policies.none")}
            onChange={(event) => setBudget((current) => ({ ...current, [name]: event.target.value }))}/><Lock name={name}/></label>)}
          <label className="md-field">{t("models.policies.warn")}<input type="number" min={1} max={100} disabled={!canEdit || busy} value={budget[policy.warn] ?? ""}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.warn]: event.target.value }))}/></label>
          <label className="md-field">{t("models.policies.interactive")}<SelectControl disabled={!canEdit || busy} value={budget[policy.interactive] ?? "warn"}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.interactive]: event.target.value }))}>
            <option value="warn">{t("models.policies.interactive.warn")}</option><option value="refuse">{t("models.policies.interactive.refuse")}</option>
          </SelectControl></label>
          {setting(policy.traceRetention) && (
            <label className="md-field">{t("models.policies.traceRetentionDays")}<input type="number" min={1} max={365} step={1}
              disabled={!canEdit || busy || Boolean(locked(policy.traceRetention))} value={traceRetentionDays}
              onChange={(event) => setTraceRetentionDays(event.target.value)}/><Lock name={policy.traceRetention}/></label>
          )}
        </div>
        <p className="md-hint">{t("models.policies.budgetLead")}</p>
        <p className="md-hint">{t("models.policies.agentLimits")}</p>
        <h3>{t("models.policies.allowances")}</h3>
        <p className="md-hint">{t("models.policies.allowancesLead")}</p>
        <div className="md-fields md-budget">
          {allowanceFields.map(([name, label]) => <label key={name} className="md-field">{t(label)}<input type="number" min={0} max={1000000} step={1}
            disabled={!canEdit || busy || Boolean(locked(name))} value={allowances[name] ?? ""}
            onChange={(event) => setAllowances((current) => ({ ...current, [name]: event.target.value }))}/><Lock name={name}/></label>)}
        </div>
        <button className="ad-button primary" disabled={!canEdit || busy}>{t("models.save")}</button>
      </form>
    </div>
    <p className="md-hint">{t("models.policies.diagnosis")}</p>
  </section>;
}
