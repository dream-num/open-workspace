import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import type { OAuthClientPolicyRules } from "@open-workspace/core/api";
import { agentProfileChanged, type AgentItemView, type AgentList, type AgentRuleView, type AgentView } from "@open-workspace/core/agent-activity";
import {
  DRIVE_FILE_TARGET_KIND,
  pendingChangeCapabilities as pcIds,
  type PendingChangeView,
} from "@open-workspace/core/pending-changes";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, capabilityLabel } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { embedded, UserText } from "@open-workspace/client-core/text";
import { Check, CirclePause, ExternalLink, History, KeyRound, Lock, Play, ShieldCheck, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ActivityList, type ReadTasks } from "./AgentActivity";
import { LinkedChatAccounts } from "./LinkedChatAccounts";
import { Appointments } from "./Appointments";
import "./connect.css";
import { SharedAgentPanel } from "./SharedAgents";
import "./agents.css";

/*
 * My agents (AGP-040 to AGP-042), from the account menu: the person's own Workspace Agent and every outside agent or
 * app they connected, in each organization. Permissions says, for each, what it may do, on which resources and toward
 * whom, who granted it, when it ends and when it was last used, and which rules the organization locked; the person
 * narrows a permission, takes one back, disconnects the app, stops trusting a terminal they trusted, or pauses their own
 * agent. Activity says what each did,
 * by task (AgentActivity.tsx). The page follows the account pages beside it, after Google Account's "Your connections
 * to third-party apps & services": a title, a lead, then cards (docs/ui/sign-in.md, "My agents").
 *
 * Every action is a capability (modules/identity/server/my-agents.ts and grants.ts), so a program does the same.
 */

type Translate = ReturnType<typeof useT>;
// The item an app that asked for scopes alone was given (core/grant.ts, `everything`), told here without loading the
// grant contract's validator into the page.
const EVERYTHING = "*";
const isScopeWide = (item: AgentItemView) => item.resource.kind === EVERYTHING && item.resource.id === undefined;

/** What an item allows, in words: its acts on the resource it names, on every one of a kind, or on everything. */
function itemPhrase(t: Translate, locale: string, item: AgentItemView, writes: boolean): string {
  // The item for all a token's scopes cover allows no more than those scopes do.
  if (isScopeWide(item) && item.acts.includes(EVERYTHING)) return t(writes ? "identity.agents.everything" : "identity.agents.everythingRead");
  const { kind, id } = item.resource;
  const every = `workspace.grantEvery.${kind}`;
  // A resource this page cannot name is never shown by its kind's code: the kind and id are in the row's details.
  const resource = item.resourceName ? embedded(item.resourceName)
    : id ? t("identity.agents.unnamed")
    : t(every) !== every ? t(every) : t("workspace.grantAllResources");
  const phrases = item.acts.map((act) => {
    const key = `workspace.grantAct.${act}`;
    const text = t(key, { form: "row", resource });
    return text === key ? t("workspace.grantAct.other", { form: "row", resource }) : text;
  });
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(phrases);
}

const standing = (item: AgentItemView, now: number) => item.revokedAt === undefined && (item.expiresAt === undefined || item.expiresAt > now);
const dayOf = (time: number) => { const date = new Date(time); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; };

/** Narrowing one permission: fewer acts, an earlier end, or asking before each use. It can only be made smaller. */
function Narrow({ item, phrase, onClose, onDone }: { item: AgentItemView; phrase: string; onClose(): void; onDone(): void }) {
  const t = useT();
  const [acts, setActs] = useState(item.acts);
  const [end, setEnd] = useState(item.expiresAt === undefined ? "" : dayOf(item.expiresAt));
  const [confirm, setConfirm] = useState(item.confirm);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const label = (act: string) => { const key = `workspace.grantAct.${act}`; const text = t(key, { form: "row", resource: "" }).trim(); return text === key ? act : text; };
  async function save() {
    setBusy(true);
    setFailure("");
    // The end of the chosen day, and never later than the permission already ends.
    const chosen = end ? new Date(`${end}T23:59:59`).getTime() : undefined;
    const expiresAt = chosen === undefined ? undefined : item.expiresAt === undefined ? chosen : Math.min(chosen, item.expiresAt);
    try {
      await callCapability("identity.app.grant.narrow", {
        id: item.id, ...(acts.length !== item.acts.length ? { acts } : {}), ...(expiresAt !== undefined && expiresAt !== item.expiresAt ? { expiresAt } : {}), ...(confirm && !item.confirm ? { confirm: true } : {}),
      });
      onDone();
    } catch (error) { setFailure(errorText(error)); setBusy(false); }
  }
  return <Modal className="file-dialog ma-dialog" labelledBy="ma-narrow-title" onClose={onClose}>
    <h2 id="ma-narrow-title">{t("identity.agents.narrowTitle")}</h2>
    <p><UserText>{phrase}</UserText></p>
    <p className="ma-note">{t("identity.agents.narrowLead")}</p>
    {item.acts.length > 1 && <fieldset className="ma-fieldset">
      <legend>{t("identity.agents.narrowActs")}</legend>
      {item.acts.map((act) => <label key={act} className="ma-check">
        <input type="checkbox" checked={acts.includes(act)} disabled={busy || (acts.length === 1 && acts.includes(act))}
          onChange={(event) => setActs(event.target.checked ? item.acts.filter((each) => each === act || acts.includes(each)) : acts.filter((each) => each !== act))}/>
        {label(act)}
      </label>)}
    </fieldset>}
    <label className="ma-field">{t("identity.agents.narrowEnd")}
      <input type="date" value={end} min={dayOf(Date.now())} max={item.expiresAt === undefined ? undefined : dayOf(item.expiresAt)} disabled={busy} onChange={(event) => setEnd(event.target.value)}/>
    </label>
    <label className="ma-check"><input type="checkbox" checked={confirm} disabled={busy || item.confirm} onChange={(event) => setConfirm(event.target.checked)}/>{t("identity.agents.narrowConfirm")}</label>
    {failure && <p className="error" role="alert">{t(failure)}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("identity.agents.cancel")}</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{t("identity.agents.save")}</button>
    </div>
  </Modal>;
}

function Item({ item, agent, here, organization, onChange, attempt }: { item: AgentItemView; agent: AgentView; here: boolean; organization: string; onChange(): void; attempt(work: () => Promise<unknown>): void }) {
  const t = useT();
  const locale = useLocale();
  const [narrowing, setNarrowing] = useState(false);
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium" });
  const phrase = itemPhrase(t, locale, item, Boolean(agent.scopes?.includes("write")));
  const live = standing(item, Date.now());
  const granter = item.source === "consent" ? item.grantedByName && t("identity.agents.grantedBy", { name: embedded(item.grantedByName) }) : t(`identity.agents.source.${item.source}`);
  const ends = item.revokedAt !== undefined ? t("identity.agents.takenBack", { date: date(item.revokedAt) })
    : item.expiresAt === undefined ? t("identity.agents.untilRevoked")
    : item.expiresAt <= Date.now() ? t("identity.agents.expired", { date: date(item.expiresAt) }) : t("identity.agents.ends", { date: date(item.expiresAt) });
  return <li className="ma-item">
    <div>
      <strong><UserText>{phrase}</UserText></strong>
      {item.audience && <span>{item.audience === "organization" ? t("identity.agents.toward.organization") : t("identity.agents.toward.recipients", { names: item.audience.map(embedded).join(", ") })}</span>}
      <span>{[granter, ends, item.usedAt ? t("identity.agents.lastUsed", { date: date(item.usedAt) }) : t("identity.agents.neverUsed")].filter(Boolean).join(" · ")}</span>
      {item.confirm && <span>{t("identity.agents.confirms")}</span>}
      {!item.resourceName && !isScopeWide(item) && <span className="ma-code">{[item.resource.kind, item.resource.id].filter(Boolean).join(" · ")}</span>}
    </div>
    {live && here && <div className="ma-item-actions">
      <button type="button" className="text-button" aria-label={t("identity.agents.narrowOf", { agent: embedded(agent.name), organization, what: phrase })} onClick={() => setNarrowing(true)}>{t("identity.agents.narrow")}</button>
      <button type="button" className="text-button" aria-label={t("identity.agents.takeBackOf", { agent: embedded(agent.name), organization, what: phrase })}
        onClick={() => attempt(() => callCapability("identity.app.grant.revoke", { id: item.id }))}>{t("identity.agents.takeBack")}</button>
    </div>}
    {narrowing && <Narrow item={item} phrase={phrase} onClose={() => setNarrowing(false)} onDone={() => { setNarrowing(false); onChange(); }}/>}
  </li>;
}

interface ConnectedAppDetail {
  grant: string;
  app: string;
  rules?: OAuthClientPolicyRules;
  recentActs?: { at: number; capability: string; outcome: string; resource?: string }[];
}

function AgentCard({ agent, detail, here, onChange, attempt }: { agent: AgentView; detail?: ConnectedAppDetail; here: boolean; onChange(): void; attempt(work: () => Promise<unknown>): void }) {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium" });
  const title = `ma-${agent.kind}-${agent.grant ?? agent.id}`;
  const now = Date.now();
  const live = agent.items.filter((item) => standing(item, now));
  const ended = agent.items.filter((item) => !standing(item, now));
  const name = embedded(agent.name);
  const organization = agent.workspaceName ?? agent.workspace;
  const kind = agent.kind === "inside" ? "identity.agents.insideKind" : agent.signIn ? "identity.agents.signInKind" : "identity.agents.appKind";
  const user = session?.principal?.user;
  const owner: AgentOwnerBadge | undefined = agent.owner ?? (
    agent.kind === "service"
      ? { kind: "organization", ...(agent.workspaceName ? { name: agent.workspaceName } : {}) }
      : agent.kind === "inside" && user
        ? { kind: "person", id: user.id, name: user.name, ...(user.picture ? { picture: user.picture } : {}) }
        : undefined
  );
  const elsewhere = !here && <p className="ma-note">{t("identity.agents.elsewhere", { organization })}</p>;
  // A token's coarse scopes, and for a sign-in app the details it was shared: who the person is, the name, the address, the groups.
  const signInScope: Record<string, string> = { openid: "workspace.appKnowsYou", profile: "workspace.appSeesProfile", email: "workspace.appSeesEmail", groups: "workspace.appSeesGroups" };
  const scope = (name: string) => t(signInScope[name] ?? (name === "read" ? "workspace.appCanRead" : name === "write" ? "workspace.appCanWrite" : "workspace.appCanAdminister"));
  return <section className="ca-card ma-agent" aria-labelledby={agent.kind === "inside" ? `${title} ${title}-organization` : title}>
    <header>
      {agent.kind === "app" ? <KeyRound size={24}/>
        : <AgentAvatar agentId={agent.id} agentName={agent.name} face={agent.face} size={32}
          state={agent.state === "suspended" ? "blocked" : agent.state === "paused" ? "waiting" : agent.work?.state === "working" ? "working" : "idle"}
          still={agent.state !== "active"} owner={owner}/>}
      <div>
        <h2 id={title}><UserText>{agent.name}</UserText></h2>
        <p id={`${title}-organization`}>{t(kind)} · {t("identity.agents.inOrganization", { organization })}</p>
      </div>
      <span className="ma-chip" data-state={agent.state}>{t(`identity.agents.state.${agent.state}`)}</span>
    </header>
    {agent.kind === "inside" && <div className="ca-row">
      <p>{agent.state === "paused" && agent.pausedAt !== undefined ? t("identity.agents.pausedSince", { date: date(agent.pausedAt) }) : agent.state === "suspended" ? t("identity.agents.suspended") : t("identity.agents.insideMay")}</p>
      {here && agent.pausable && agent.state !== "suspended" && <div className="ma-actions">
        {agent.state === "paused"
          ? <button type="button" className="secondary" aria-label={t("identity.agents.resumeOf", { agent: name })} onClick={() => attempt(() => callCapability("identity.agent.resume"))}><Play size={18}/>{t("identity.agents.resume")}</button>
          : <button type="button" className="secondary" aria-label={t("identity.agents.pauseOf", { agent: name })} onClick={() => attempt(() => callCapability("identity.agent.pause"))}><CirclePause size={18}/>{t("identity.agents.pause")}</button>}
      </div>}
      {elsewhere}
    </div>}
    {agent.kind === "app" && <>
      <div className="ca-row">
        <p className="ma-note">{[agent.grantedAt !== undefined && t("identity.agents.granted", { date: date(agent.grantedAt) }), agent.usedAt ? t("identity.agents.lastUsed", { date: date(agent.usedAt) }) : t("identity.agents.neverUsed")].filter(Boolean).join(" · ")}</p>
        {agent.scopes?.length ? <p className="ma-note">{t("identity.agents.scopes", { scopes: agent.scopes.map(scope).join(" · ") })}</p> : null}
        {detail?.rules && <p className="ma-note">
          {[
            detail.rules.readOnly ? t("identity.apps.ruleReadOnly") : "",
            detail.rules.allowedToolsets?.length ? t("identity.apps.ruleToolsets", { list: detail.rules.allowedToolsets.join(", ") }) : "",
            detail.rules.blockedSensitivityLabels?.length ? t("identity.apps.ruleBlockedLabels", { list: detail.rules.blockedSensitivityLabels.join(", ") }) : "",
          ].filter(Boolean).join(" · ")}
        </p>}
        {detail?.recentActs && detail.recentActs.length > 0 && <div className="ma-recent-acts">
          <p className="ma-note"><strong>{t("identity.agents.recentActs")}</strong></p>
          <ul className="ma-items">
            {detail.recentActs.slice(0, 5).map((act, index) => <li key={`${act.at}:${act.capability}:${index}`} className="ma-item">
              <div>
                <details><summary>{capabilityLabel(t, act.capability)} · {t(act.outcome === "done" ? "identity.agents.state.done"
                  : act.outcome === "forbidden" ? "identity.agents.state.refused" : "identity.agents.state.failed")} · {date(act.at)}</summary>
                  <code>{act.capability} · {act.outcome}</code>
                </details>
              </div>
            </li>)}
          </ul>
        </div>}
        {agent.signIn && <p>{t("identity.agents.signInOnly")}</p>}
        {!agent.signIn && !live.length && <p>{t("identity.agents.noItems")}</p>}
      </div>
      {agent.trustedUntil !== undefined && <div className="ca-row ma-trusted">
        <p><strong>{t("identity.agents.trustedUntil", { time: displayDate(agent.trustedUntil, locale, { dateStyle: "medium", timeStyle: "short" }) })}</strong></p>
        <p className="ma-note">{t("identity.agents.trustedLead")}</p>
        {here && <div className="ma-actions">
          <button type="button" className="secondary" aria-label={t("identity.agents.stopTrustingOf", { agent: name, organization })}
            onClick={() => attempt(() => callCapability("identity.app.trust.end", { grant: agent.grant }))}>{t("identity.agents.stopTrusting")}</button>
        </div>}
      </div>}
      {live.length > 0 && <ul className="ma-items" aria-label={t("identity.agents.itemsOf", { agent: name })}>
        {live.map((item) => <Item key={item.id} item={item} agent={agent} here={here} organization={organization} onChange={onChange} attempt={attempt}/>)}
      </ul>}
      {ended.length > 0 && <details className="ca-row ma-ended">
        <summary>{t("identity.agents.ended", { count: ended.length })}</summary>
        <ul className="ma-items">{ended.map((item) => <Item key={item.id} item={item} agent={agent} here={here} organization={organization} onChange={onChange} attempt={attempt}/>)}</ul>
      </details>}
      <div className="ca-row ma-actions">
        {elsewhere}
        <button type="button" className="text-button" aria-label={t("identity.agents.disconnectOfIn", { agent: name, organization })}
          onClick={() => attempt(() => callCapability("identity.app.revoke", { grant: agent.grant }))}>{t("identity.agents.disconnect")}</button>
      </div>
    </>}
    {here && <div className="ca-row"><a className="ma-link" href={`#/agents/activity/${encodeURIComponent(agent.id)}`}><History size={16}/>{t("identity.agents.activityOf", { agent: name })}</a></div>}
  </section>;
}

function Rules({ rules, organization }: { rules: AgentRuleView[]; organization: string }) {
  const t = useT();
  // A value or a level this page has no words for is shown as the rule gives it.
  const said = (key: string, raw: string) => { const text = t(key); return text === key ? raw : text; };
  const value = (rule: AgentRuleView) => typeof rule.value === "boolean" ? t(rule.value ? "identity.agents.rule.on" : "identity.agents.rule.off") : said(`identity.agents.rule.${rule.value}`, rule.value);
  return <section className="ca-card" aria-labelledby="ma-rules">
    <header><ShieldCheck size={24}/><div><h2 id="ma-rules">{t("identity.agents.rules")}</h2><p>{t("identity.agents.rulesLead", { organization })}</p></div></header>
    <ul className="ma-items" aria-label={t("identity.agents.rules")}>
      {rules.map((rule) => <li key={rule.key} className="ma-item">
        <div>
          <strong>{rule.label}</strong>
          <span>{value(rule)} · {said(`identity.agents.level.${rule.level}`, rule.level)}</span>
          {rule.locked && <span className="ma-locked"><Lock size={16}/>{rule.locked.reason ? t("identity.agents.lockedWhy", { reason: rule.locked.reason }) : t("identity.agents.locked")}</span>}
        </div>
      </li>)}
    </ul>
  </section>;
}

/**
 * Model-free Pending Changes review list inside My agents (BP70 / Part P.3 + Part N).
 * Keeps outside-agent staged sheet/doc edits inspectable, confirmable, discardable, and undoable
 * even when no AI model or inside Workspace Agent is configured.
 */
function PendingChangesTab({ scope }: { scope?: string }) {
  const t = useT();
  const [items, setItems] = useState<PendingChangeView[]>([]);
  const [expandedId, setExpandedId] = useState<string>();
  const [busyId, setBusyId] = useState<string>();
  const [statusMsg, setStatusMsg] = useState("");
  const [failure, setFailure] = useState("");

  const load = useCallback(async () => {
    if (!scope) return;
    try {
      const res = await callCapability<{ items: PendingChangeView[] }>(pcIds.list, {
        statuses: ["pending", "changes_requested", "confirmed"],
        includeDirectEdits: false,
        limit: 50,
      });
      setItems(res.items ?? []);
      setFailure("");
    } catch (error) {
      setFailure(errorText(error));
    }
  }, [scope]);

  useEffect(() => {
    if (!scope) return;
    void load();
  }, [load, scope]);

  async function runAction(id: string, work: () => Promise<void>, successMessage?: string) {
    if (busyId) return;
    setBusyId(id);
    setFailure("");
    setStatusMsg("");
    try {
      await work();
      if (successMessage) setStatusMsg(successMessage);
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusyId(undefined);
    }
  }

  const openDetails = (item: PendingChangeView) => runAction(item.id, async () => {
    if (!item.detailOpenedAt && (item.status === "pending" || item.status === "changes_requested")) {
      await callCapability(pcIds.markOpened, { id: item.id });
    }
    setExpandedId((prev) => prev === item.id ? undefined : item.id);
  });

  const confirmItem = (item: PendingChangeView, fromCard: boolean) => runAction(item.id, async () => {
    const res = await callCapability<{ status: "confirmed" | "conflict"; conflictMessage?: string }>(pcIds.confirm, {
      id: item.id,
      fromCard,
    });
    if (res.status === "conflict") {
      setExpandedId(item.id);
      throw new Error(res.conflictMessage || t("identity.agents.pending.conflict"));
    }
  }, t("identity.agents.pending.confirmedNotice"));

  const discardItem = (item: PendingChangeView) => runAction(item.id, async () => {
    await callCapability(pcIds.discard, { id: item.id });
  }, t("identity.agents.pending.discardedNotice"));

  const undoItem = (item: PendingChangeView) => runAction(item.id, async () => {
    await callCapability(pcIds.undo, { id: item.id, kind: "pending_change" });
  }, t("identity.agents.pending.undoneNotice"));

  const activeItems = items.filter((item) => item.status === "pending" || item.status === "changes_requested");
  const undoableConfirmed = items.filter((item) => item.status === "confirmed" && item.canUndo && !item.undoneAt).slice(0, 5);

  return <section className="ca-card" aria-labelledby="ma-pending" data-testid="agents-pending-changes">
    <header>
      <ShieldCheck size={24}/>
      <div>
        <h2 id="ma-pending">{t("identity.agents.tab.pending")}</h2>
        <p>{t("identity.agents.pending.lead")}</p>
      </div>
    </header>
    {failure && <p className="ca-error" role="alert">{failure}</p>}
    {statusMsg && <p className="ca-row" role="status">{statusMsg}</p>}
    {activeItems.length === 0 && undoableConfirmed.length === 0 && (
      <p className="ca-row">{t("identity.agents.pending.empty")}</p>
    )}
    {activeItems.length > 0 && <ul className="ma-items" aria-label={t("identity.agents.tab.pending")}>
      {activeItems.map((item) => {
        const isExpanded = expandedId === item.id;
        const canConfirmCard = !item.requiresDetailReview || item.detailOpenedAt !== undefined;
        const isBusy = busyId === item.id;
        return <li key={item.id} className="ma-item" data-pending-id={item.id} data-priority={item.priority}>
          <div>
            <strong><UserText>{item.summary}</UserText></strong>
            {item.targetLabel && <span><UserText>{item.targetLabel}</UserText></span>}
            {item.computedFacts.summaryLines.length > 0 && <span>{item.computedFacts.summaryLines.join(" · ")}</span>}
            {typeof item.computedFacts.cellsRemoved === "number" && item.computedFacts.cellsRemoved > 0 && (
              <span>{t("identity.agents.pending.cellsRemoved", { count: item.computedFacts.cellsRemoved })}</span>
            )}
            {item.computedFacts.reachesExternal && <span>{t("identity.agents.pending.reachesExternal")}</span>}
            {!item.canUndo && <span>{t("identity.agents.pending.cannotUndo")}</span>}
            {item.requiresDetailReview && !item.detailOpenedAt && (
              <span>{t("identity.agents.pending.openToConfirm")}</span>
            )}
            {isExpanded && <div className="ma-pending-detail" data-testid={`agents-pending-detail-${item.id}`}>
              {item.requireDetailReasons.length > 0 && <p>{item.requireDetailReasons.join(" · ")}</p>}
              {item.targetKind === DRIVE_FILE_TARGET_KIND && item.targetId && (
                <p>
                  <a className="ma-link" href={`#/file/${encodeURIComponent(item.targetId)}`}>
                    <ExternalLink size={16}/>{t("identity.agents.pending.openFile")}
                  </a>
                </p>
              )}
              {item.conflictMessage && (
                <p className="ca-error" role="alert">{item.conflictMessage}</p>
              )}
            </div>}
          </div>
          <div className="ma-item-actions">
            <button type="button" className="text-button" disabled={isBusy} data-testid={`agents-pending-details-${item.id}`} onClick={() => void openDetails(item)}>
              {isExpanded ? t("identity.agents.pending.hideDetails") : t("identity.agents.pending.viewDetails")}
            </button>
            {(isExpanded || canConfirmCard) && (
              <button type="button" className="primary" disabled={isBusy} data-testid={`agents-pending-confirm-${item.id}`} onClick={() => void confirmItem(item, !isExpanded && !item.detailOpenedAt)}>
                <Check size={16}/>{t("identity.agents.pending.confirm")}
              </button>
            )}
            <button type="button" className="text-button" disabled={isBusy} data-testid={`agents-pending-discard-${item.id}`} onClick={() => void discardItem(item)}>
              <X size={16}/>{t("identity.agents.pending.discard")}
            </button>
          </div>
        </li>;
      })}
    </ul>}
    {undoableConfirmed.length > 0 && <>
      <h3 className="ca-row">{t("identity.agents.pending.recentConfirmed")}</h3>
      <ul className="ma-items">
        {undoableConfirmed.map((item) => <li key={item.id} className="ma-item" data-confirmed-pending-id={item.id}>
          <div>
            <strong><UserText>{item.summary}</UserText></strong>
            {item.targetLabel && <span><UserText>{item.targetLabel}</UserText></span>}
          </div>
          <div className="ma-item-actions">
            <button type="button" className="text-button" disabled={busyId === item.id} data-testid={`agents-pending-undo-${item.id}`} onClick={() => void undoItem(item)}>
              {t("identity.agents.pending.undo")}
            </button>
          </div>
        </li>)}
      </ul>
    </>}
  </section>;
}

export default function AgentsPage({ app, route }: AppPageProps) {
  const t = useT();
  const who = useSession();
  const scope = sessionScope(who);
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const current = who?.principal?.workspace;
  const [, , place = "", chosen = ""] = route.split("/");
  const showShared = withAccounts && current && current.role !== "guest";
  const tab = place === "shared" && showShared ? "shared" : place === "activity" ? "activity" : place === "pending" ? "pending" : "permissions";
  const agent = chosen ? decodeURIComponent(chosen) : "";
  const [answer, setAnswer] = useState<{ scope: string; list: AgentList; appDetails: Map<string, ConnectedAppDetail> }>();
  const list = answer?.scope === scope ? answer?.list : undefined;
  const appDetails = answer?.scope === scope ? answer?.appDetails : undefined;
  const [revision, setRevision] = useState(0);
  const [failure, setFailure] = useState("");
  const load = useCallback(() => setRevision(value => value + 1), []);
  useLiveEvents([agentProfileChanged], load, load);
  useEffect(() => {
    if (!scope || tab === "shared") return;
    let active = true;
    Promise.all([
      callCapability<AgentList>("identity.agent.list"),
      callCapability<ConnectedAppDetail[]>("identity.app.list").catch(() => []),
    ]).then(([found, details]) => {
      if (active) {
        setAnswer({ scope, list: found, appDetails: new Map(details.map((item) => [item.grant, item])) });
        setFailure("");
      }
    }, (error: unknown) => { if (active) { setAnswer(undefined); setFailure(errorText(error)); } });
    window.addEventListener("focus", load);
    return () => { active = false; window.removeEventListener("focus", load); };
  }, [scope, revision, load, tab]);
  const attempt = (work: () => Promise<unknown>) => {
    setFailure("");
    void work().then(load, (error: unknown) => setFailure(errorText(error)));
  };
  // The organization the person works in comes first: there they can change things.
  const agents = [...list?.agents ?? []].sort((left, right) => Number(right.workspace === current?.id) - Number(left.workspace === current?.id));
  const here = agents.filter((entry) => entry.workspace === current?.id && !entry.signIn);
  const read = useCallback<ReadTasks>((input) => callCapability("identity.activity.list", { ...input, ...(agent ? { agent } : {}) }), [agent]);
  return <div className="ph ca-shell">
    <ProductBar app={app}/>
    <main className="ca-page ma-page">
      <h1>{t("identity.agents.title")}</h1>
      {tab !== "shared" && <p className="ca-lead">{t("identity.agents.lead")}</p>}
      {/* A workspace of one's own has no accounts: nothing signs in, so only the person's own agent is told apart. */}
      {!withAccounts && <p className="ma-note ma-local">{t("identity.agents.noAccounts")}</p>}
      <>
        <div className="ma-tabs" role="tablist" aria-label={t("identity.agents.tabs")}>
          <a role="tab" aria-selected={tab === "permissions"} className="ma-tab" href="#/agents">{t("identity.agents.tab.permissions")}</a>
          {showShared && <a role="tab" aria-selected={tab === "shared"} className="ma-tab" href="#/agents/shared">{t("identity.shared.title")}</a>}
          <a role="tab" aria-selected={tab === "activity"} className="ma-tab" href="#/agents/activity">{t("identity.agents.tab.activity")}</a>
          <a role="tab" aria-selected={tab === "pending"} className="ma-tab" href="#/agents/pending">{t("identity.agents.tab.pending")}</a>
        </div>
        {failure && tab !== "shared" && <p className="ca-error" role="alert">{t(failure)}</p>}
        {tab === "shared" && <SharedAgentPanel key={scope} selected={agent}/>}
        {tab === "permissions" && <>
          {!list && !failure && <p className="ca-row" role="status">{t("identity.agents.loading")}</p>}
          {list && !agents.length && <p className="ca-row">{t("identity.agents.none")} {withAccounts && <a className="ma-link" href="#/connect">{t("identity.agents.connectOne")}</a>}</p>}
          {agents.map((entry) => <AgentCard key={`${entry.kind}:${entry.grant ?? entry.id}:${entry.workspace}`} agent={entry} detail={entry.grant ? appDetails?.get(entry.grant) : undefined} here={entry.workspace === current?.id} onChange={load} attempt={attempt}/>)}
          {list && current && <LinkedChatAccounts key={scope} revision={revision} onChange={load}/>}
          {list && <Appointments revision={revision} attempt={attempt}/>}
          {list && <Rules rules={list.rules} organization={current?.name ?? ""}/>}
        </>}
        {tab === "activity" && <section className="ca-card" aria-labelledby="ma-activity">
          <header><History size={24}/><div><h2 id="ma-activity">{t("identity.agents.tab.activity")}</h2><p>{t("identity.agents.activityIn", { organization: current?.name ?? "" })}</p></div>
            <label className="ma-filter">{t("identity.agents.activity.agent")}
              <SelectControl value={agent} onChange={(event) => { location.hash = `#/agents/activity${event.target.value ? `/${encodeURIComponent(event.target.value)}` : ""}`; }}>
                <option value="">{t("identity.agents.activity.all")}</option>
                {here.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </SelectControl>
            </label>
          </header>
          <ActivityList read={read} undo empty={t("identity.agents.activity.none")} label={t("identity.agents.tab.activity")}/>
        </section>}
        {tab === "pending" && <PendingChangesTab key={scope} scope={scope}/>}
      </>
    </main>
  </div>;
}
