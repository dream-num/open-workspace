import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useId, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  RETENTION_MAX_DAYS, retentionActions, retentionApps, retentionCapabilities, retentionCheckApps,
  type LegalHold, type RetentionAction, type RetentionApp, type RetentionCheckApp,
  type RetentionDecision, type RetentionRule,
} from "@open-workspace/core/retention";
import "./retention.css";

/*
 * Security › Retention (BP21; RET-001 to RET-006): manages organization retention rules per app, places and releases
 * legal holds (which always override retention rules), and evaluates whether policy-driven deletion is permitted for
 * a resource. Follows the Admin console's GM3 tables, buttons, fields and dialogs (docs/ui/admin.md).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function parseCsvIds(raw: string): string[] | undefined {
  const parts = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

export default function Retention() {
  const t = useT();
  const locale = useLocale();
  const workspace = useSession()?.principal?.workspace?.id;
  const rulesHeadingId = useId();
  const holdsHeadingId = useId();
  const checkHeadingId = useId();

  const [rules, setRules] = useState<RetentionRule[]>();
  const [holds, setHolds] = useState<LegalHold[]>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const [editingRule, setEditingRule] = useState<RetentionRule | "new">();
  const [deletingRule, setDeletingRule] = useState<RetentionRule>();
  const [creatingHold, setCreatingHold] = useState(false);
  const [releasingHold, setReleasingHold] = useState<LegalHold>();

  // Policy deletion check form state.
  const [checkApp, setCheckApp] = useState<RetentionCheckApp>("chat");
  const [checkResourceId, setCheckResourceId] = useState("msg-1");
  const [checkContainerId, setCheckContainerId] = useState("");
  const [checkUserId, setCheckUserId] = useState("");
  const [checkAgeDays, setCheckAgeDays] = useState(45);
  const [decision, setDecision] = useState<RetentionDecision>();
  const [checking, setChecking] = useState(false);

  const formatDate = useCallback(
    (time: number | undefined) => time ? displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" }) : "—",
    [locale],
  );

  const load = useCallback(async () => {
    try {
      const [listedRules, listedHolds] = await Promise.all([
        capability<RetentionRule[]>(retentionCapabilities.ruleList.id, {}),
        capability<LegalHold[]>(retentionCapabilities.holdList.id, {}),
      ]);
      setRules(listedRules);
      setHolds(listedHolds);
      setFailure("");
    } catch (error) {
      setFailure(errorText(error));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function toggleRuleEnabled(rule: RetentionRule) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<RetentionRule>(retentionCapabilities.ruleSave.id, {
        id: rule.id,
        app: rule.app,
        name: rule.name,
        retentionDays: rule.retentionDays,
        action: rule.action,
        enabled: !rule.enabled,
        ...(rule.scope ? { scope: rule.scope } : {}),
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      setNotice(t("admin.retention.ruleSavedNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(id: string) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<{ deleted: string }>(retentionCapabilities.ruleDelete.id, {
        id,
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      setDeletingRule(undefined);
      setNotice(t("admin.retention.ruleDeletedNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function runCheck() {
    setChecking(true);
    setFailure("");
    try {
      const now = Date.now();
      const age = Number.isFinite(checkAgeDays) && checkAgeDays >= 0 ? checkAgeDays : 0;
      const result = await capability<RetentionDecision>(retentionCapabilities.check.id, {
        app: checkApp,
        resourceId: checkResourceId.trim() || "item-1",
        ...(checkContainerId.trim() ? { containerId: checkContainerId.trim(), scope: checkContainerId.trim() } : {}),
        ...(checkUserId.trim() ? { userIds: [checkUserId.trim()] } : {}),
        createdAt: Math.max(0, now - Math.round(age * DAY_MS)),
        asOf: now,
      });
      setDecision(result);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setChecking(false);
    }
  }

  return <>
    <h1>{t("admin.retention.title")}</h1>
    <p className="ad-lead">{t("admin.retention.lead")}</p>
    <p className="ad-message ret-discovery-notice" role="note" data-testid="retention-decisions-discovery-notice">
      {t("admin.retention.decisionsDiscoveryNotice")}
    </p>
    <div className="ad-actions">
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => { setFailure(""); setNotice(""); setEditingRule("new"); }}>
        {t("admin.retention.addRule")}
      </button>
      <button type="button" className="ad-button" disabled={busy} onClick={() => { setFailure(""); setNotice(""); setCreatingHold(true); }}>
        {t("admin.retention.createHold")}
      </button>
      <button type="button" className="ad-button" disabled={busy} onClick={() => void load()}>
        {t("admin.retention.refresh")}
      </button>
    </div>
    {failure && !editingRule && !deletingRule && !creatingHold && !releasingHold && <p className="ad-error" role="alert">{failure}</p>}
    {notice && !failure && <p className="ad-message" role="status">{notice}</p>}

    <section className="ad-section" aria-labelledby={rulesHeadingId}>
      <h2 id={rulesHeadingId}>{t("admin.retention.rulesHeading")}</h2>
      {!rules && !failure && <LoadingBar label={t("admin.loading")}/>}
      {rules && rules.length === 0 && <p className="ad-message">{t("admin.retention.noRules")}</p>}
      {rules && rules.length > 0 && <div className="ret-scroll">
        <table className="ad-table ad-records" aria-label={t("admin.retention.rulesHeading")}>
          <thead>
            <tr>
              <th>{t("admin.retention.col.name")}</th>
              <th>{t("admin.retention.col.app")}</th>
              <th>{t("admin.retention.col.action")}</th>
              <th>{t("admin.retention.col.days")}</th>
              <th>{t("admin.retention.col.scope")}</th>
              <th>{t("admin.retention.col.status")}</th>
              <th>{t("admin.retention.col.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((rule) => <tr key={rule.id}>
              <td className="ad-record-title">
                <div>{rule.name}</div>
                <div className="ret-meta"><code className="ad-code">{rule.id}</code></div>
              </td>
              <td data-label={t("admin.retention.col.app")}>{t(`admin.retention.app.${rule.app}`)}</td>
              <td data-label={t("admin.retention.col.action")}>{t(`admin.retention.action.${rule.action}`)}</td>
              <td data-label={t("admin.retention.col.days")}>
                {rule.action === "keep" && rule.retentionDays === 0
                  ? t("admin.retention.indefinite")
                  : t("admin.retention.daysValue", { days: rule.retentionDays })}
              </td>
              <td data-label={t("admin.retention.col.scope")}>{rule.scope ? <code className="ad-code">{rule.scope}</code> : t("admin.retention.scopeAll")}</td>
              <td className="ad-record-status">
                <span className={rule.enabled ? "ad-status" : "ad-status not_loaded"}>
                  {rule.enabled ? t("admin.retention.enabled") : t("admin.retention.disabled")}
                </span>
              </td>
              <td>
                <div className="ret-row-actions">
                  <button type="button" className="ad-button" disabled={busy} onClick={() => setEditingRule(rule)}>
                    {t("admin.retention.edit")}
                  </button>
                  <button type="button" className="ad-button" disabled={busy} onClick={() => void toggleRuleEnabled(rule)}>
                    {rule.enabled ? t("admin.retention.disable") : t("admin.retention.enable")}
                  </button>
                  <button type="button" className="ad-button" disabled={busy} onClick={() => setDeletingRule(rule)}>
                    {t("admin.retention.delete")}
                  </button>
                </div>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </section>

    <section className="ad-section" aria-labelledby={holdsHeadingId}>
      <h2 id={holdsHeadingId}>{t("admin.retention.holdsHeading")}</h2>
      <p className="ad-hint">{t("admin.retention.holdsHint")}</p>
      {!holds && !failure && <LoadingBar label={t("admin.loading")}/>}
      {holds && holds.length === 0 && <p className="ad-message">{t("admin.retention.noHolds")}</p>}
      {holds && holds.length > 0 && <div className="ret-scroll">
        <table className="ad-table ad-records" aria-label={t("admin.retention.holdsHeading")}>
          <thead>
            <tr>
              <th>{t("admin.retention.col.name")}</th>
              <th>{t("admin.retention.col.app")}</th>
              <th>{t("admin.retention.col.targets")}</th>
              <th>{t("admin.retention.col.reason")}</th>
              <th>{t("admin.retention.col.state")}</th>
              <th>{t("admin.retention.col.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {holds.map((hold) => <tr key={hold.id}>
              <td className="ad-record-title">
                <div>{hold.name}</div>
                <div className="ret-meta">{formatDate(hold.createdAt)}</div>
              </td>
              <td data-label={t("admin.retention.col.app")}>{t(`admin.retention.app.${hold.app}`)}</td>
              <td data-label={t("admin.retention.col.targets")}>
                {!hold.targetUsers?.length && !hold.targetResources?.length
                  ? t("admin.retention.targetsAll")
                  : <>
                    {hold.targetUsers?.length ? <div>{t("admin.retention.usersCount", { count: hold.targetUsers.length })}</div> : null}
                    {hold.targetResources?.length ? <div>{t("admin.retention.resourcesCount", { count: hold.targetResources.length })}</div> : null}
                  </>}
              </td>
              <td data-label={t("admin.retention.col.reason")}>
                <div>{hold.reason}</div>
                {hold.releaseReason && <div className="ret-meta">{t("admin.retention.releasedWithReason", { reason: hold.releaseReason })}</div>}
              </td>
              <td className="ad-record-status">
                <span className={hold.state === "active" ? "ad-status refused" : "ad-status not_loaded"}>
                  {t(`admin.retention.holdState.${hold.state}`)}
                </span>
                {hold.releasedAt && <div className="ret-meta">{formatDate(hold.releasedAt)}</div>}
              </td>
              <td>
                <div className="ret-row-actions">
                  {hold.state === "active"
                    ? <button type="button" className="ad-button" disabled={busy} onClick={() => setReleasingHold(hold)}>
                      {t("admin.retention.release")}
                    </button>
                    : <span className="ret-meta">—</span>}
                </div>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </section>

    <section className="ad-section" aria-labelledby={checkHeadingId}>
      <h2 id={checkHeadingId}>{t("admin.retention.checkHeading")}</h2>
      <div className="ret-check-card">
        <p className="ad-hint">{t("admin.retention.checkLead")}</p>
        <div className="ret-check-grid">
          <label className="ad-field">
            {t("admin.retention.col.app")}
            <SelectControl className="ad-input" value={checkApp} onChange={(event) => setCheckApp(event.target.value as RetentionCheckApp)}>
              {retentionCheckApps.map((app) => <option key={app} value={app}>{t(`admin.retention.app.${app}`)}</option>)}
            </SelectControl>
          </label>
          <label className="ad-field">
            {t("admin.retention.checkResourceId")}
            <input type="text" className="ad-input" value={checkResourceId} onChange={(event) => setCheckResourceId(event.target.value)} />
          </label>
          <label className="ad-field">
            {t("admin.retention.checkContainer")}
            <input type="text" className="ad-input" value={checkContainerId} onChange={(event) => setCheckContainerId(event.target.value)} placeholder={t("admin.retention.optionalPlaceholder")} />
          </label>
          <label className="ad-field">
            {t("admin.retention.checkUser")}
            <input type="text" className="ad-input" value={checkUserId} onChange={(event) => setCheckUserId(event.target.value)} placeholder={t("admin.retention.optionalPlaceholder")} />
          </label>
          <label className="ad-field">
            {t("admin.retention.checkAgeDays")}
            <input type="number" className="ad-input" min={0} max={RETENTION_MAX_DAYS} value={checkAgeDays} onChange={(event) => setCheckAgeDays(Number(event.target.value))} />
          </label>
          <button type="button" className="ad-button primary" disabled={checking || !checkResourceId.trim()} onClick={() => void runCheck()}>
            {t("admin.retention.checkButton")}
          </button>
        </div>
        {decision && (
          <div className={`ret-verdict ${decision.allowed ? "allowed" : "blocked"}`} role="status">
            <div className="ret-verdict-title">
              {decision.allowed
                ? t("admin.retention.verdictAllowed")
                : decision.blockedBy === "hold"
                  ? t("admin.retention.verdictBlockedByHold")
                  : t("admin.retention.verdictBlockedByRule")}
            </div>
            {decision.reason && <div className="ret-verdict-reason">{decision.reason}</div>}
            {decision.holdId && <div className="ret-verdict-reason">{t("admin.retention.holdIdLabel")}: <code className="ad-code">{decision.holdId}</code></div>}
            {decision.ruleId && <div className="ret-verdict-reason">{t("admin.retention.ruleIdLabel")}: <code className="ad-code">{decision.ruleId}</code></div>}
          </div>
        )}
      </div>
    </section>

    {editingRule && <RuleDialog
      initial={editingRule === "new" ? undefined : editingRule}
      workspace={workspace}
      onClose={() => setEditingRule(undefined)}
      onSaved={() => {
        setEditingRule(undefined);
        setNotice(t("admin.retention.ruleSavedNotice"));
        void load();
      }}
    />}

    {deletingRule && <Dialog title={t("admin.retention.deleteRuleTitle")} onClose={() => { if (!busy) setDeletingRule(undefined); }}>
      <p>{t("admin.retention.deleteRuleLead", { name: deletingRule.name })}</p>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      <div className="ret-dialog-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setDeletingRule(undefined)}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void deleteRule(deletingRule.id)}>{t("admin.retention.delete")}</button>
      </div>
    </Dialog>}

    {creatingHold && <HoldDialog
      workspace={workspace}
      onClose={() => setCreatingHold(false)}
      onCreated={() => {
        setCreatingHold(false);
        setNotice(t("admin.retention.holdCreatedNotice"));
        void load();
      }}
    />}

    {releasingHold && <ReleaseHoldDialog
      hold={releasingHold}
      workspace={workspace}
      onClose={() => setReleasingHold(undefined)}
      onReleased={() => {
        setReleasingHold(undefined);
        setNotice(t("admin.retention.holdReleasedNotice"));
        void load();
      }}
    />}
  </>;
}

function RuleDialog({ initial, workspace, onClose, onSaved }: { initial?: RetentionRule; workspace?: string; onClose(): void; onSaved(): void }) {
  const t = useT();
  const [name, setName] = useState(initial?.name ?? "");
  const [app, setApp] = useState<RetentionApp>(initial?.app ?? "chat");
  const [action, setAction] = useState<RetentionAction>(initial?.action ?? "expire");
  const [retentionDays, setRetentionDays] = useState(initial?.retentionDays ?? 30);
  const [scope, setScope] = useState(initial?.scope ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function submit() {
    setBusy(true);
    setFailure("");
    try {
      await capability<RetentionRule>(retentionCapabilities.ruleSave.id, {
        ...(initial ? { id: initial.id } : {}),
        app,
        name: name.trim(),
        retentionDays,
        action,
        enabled,
        ...(scope.trim() ? { scope: scope.trim() } : {}),
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      onSaved();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={initial ? t("admin.retention.editRuleTitle") : t("admin.retention.addRuleTitle")} onClose={() => { if (!busy) onClose(); }}>
    <div className="ad-edit">
      <label className="ad-field">
        {t("admin.retention.col.name")}
        <input type="text" className="ad-input" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="ad-field">
        {t("admin.retention.col.app")}
        <SelectControl className="ad-input" value={app} disabled={busy} onChange={(event) => setApp(event.target.value as RetentionApp)}>
          {retentionApps.map((entry) => <option key={entry} value={entry}>{t(`admin.retention.app.${entry}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.retention.col.action")}
        <SelectControl className="ad-input" value={action} disabled={busy} onChange={(event) => setAction(event.target.value as RetentionAction)}>
          {retentionActions.map((entry) => <option key={entry} value={entry}>{t(`admin.retention.action.${entry}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.retention.col.days")}
        <input
          type="number"
          className="ad-input"
          min={action === "expire" ? 1 : 0}
          max={RETENTION_MAX_DAYS}
          value={retentionDays}
          disabled={busy}
          onChange={(event) => setRetentionDays(Number(event.target.value))}
        />
      </label>
      <label className="ad-field">
        {t("admin.retention.col.scope")}
        <input type="text" className="ad-input" value={scope} disabled={busy} onChange={(event) => setScope(event.target.value)} placeholder={t("admin.retention.scopePlaceholder")} />
      </label>
      <label className="ad-switch">
        <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => setEnabled(event.target.checked)} />
        <span>{t("admin.retention.enabled")}</span>
      </label>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      <div className="ret-dialog-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy || !name.trim()} onClick={() => void submit()}>
          {t("admin.retention.saveRule")}
        </button>
      </div>
    </div>
  </Dialog>;
}

function HoldDialog({ workspace, onClose, onCreated }: { workspace?: string; onClose(): void; onCreated(): void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [app, setApp] = useState<RetentionApp>("chat");
  const [targetUsers, setTargetUsers] = useState("");
  const [targetResources, setTargetResources] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function submit() {
    setBusy(true);
    setFailure("");
    try {
      const users = parseCsvIds(targetUsers);
      const resources = parseCsvIds(targetResources);
      await capability<LegalHold>(retentionCapabilities.holdCreate.id, {
        name: name.trim(),
        app,
        reason: reason.trim(),
        ...(users ? { targetUsers: users } : {}),
        ...(resources ? { targetResources: resources } : {}),
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      onCreated();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("admin.retention.createHoldTitle")} onClose={() => { if (!busy) onClose(); }}>
    <div className="ad-edit">
      <label className="ad-field">
        {t("admin.retention.col.name")}
        <input type="text" className="ad-input" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="ad-field">
        {t("admin.retention.col.app")}
        <SelectControl className="ad-input" value={app} disabled={busy} onChange={(event) => setApp(event.target.value as RetentionApp)}>
          {retentionApps.map((entry) => <option key={entry} value={entry}>{t(`admin.retention.app.${entry}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">
        {t("admin.retention.targetUsers")}
        <input type="text" className="ad-input" value={targetUsers} disabled={busy} onChange={(event) => setTargetUsers(event.target.value)} placeholder={t("admin.retention.csvPlaceholder")} />
      </label>
      <label className="ad-field">
        {t("admin.retention.targetResources")}
        <input type="text" className="ad-input" value={targetResources} disabled={busy} onChange={(event) => setTargetResources(event.target.value)} placeholder={t("admin.retention.csvPlaceholder")} />
      </label>
      <label className="ad-field">
        {t("admin.retention.col.reason")}
        <textarea className="ad-input" value={reason} disabled={busy} onChange={(event) => setReason(event.target.value)} placeholder={t("admin.retention.reasonPlaceholder")} />
      </label>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      <div className="ret-dialog-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy || !name.trim() || !reason.trim()} onClick={() => void submit()}>
          {t("admin.retention.createHoldConfirm")}
        </button>
      </div>
    </div>
  </Dialog>;
}

function ReleaseHoldDialog({ hold, workspace, onClose, onReleased }: { hold: LegalHold; workspace?: string; onClose(): void; onReleased(): void }) {
  const t = useT();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function submit() {
    setBusy(true);
    setFailure("");
    try {
      await capability<LegalHold>(retentionCapabilities.holdRelease.id, {
        id: hold.id,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      onReleased();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("admin.retention.releaseHoldTitle")} onClose={() => { if (!busy) onClose(); }}>
    <div className="ad-edit">
      <p>{t("admin.retention.releaseHoldLead", { name: hold.name })}</p>
      <label className="ad-field">
        {t("admin.retention.releaseReason")}
        <textarea className="ad-input" value={reason} disabled={busy} onChange={(event) => setReason(event.target.value)} placeholder={t("admin.retention.optionalPlaceholder")} />
      </label>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      <div className="ret-dialog-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void submit()}>
          {t("admin.retention.releaseHoldConfirm")}
        </button>
      </div>
    </div>
  </Dialog>;
}
