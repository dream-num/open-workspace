import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  ChatPolicyView, ExternalPolicy, FileSharingPolicy, HistoryDefault, RetentionSweepResult, ThirdPartyAppsPolicy,
} from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { chatApi } from "./api";

/*
 * Admin › Apps › Chat policy controls (BP33; CHT-BP-001 to CHT-BP-010).
 * Manages history defaults & lock, automatic message expiry through RETENTION_PORT,
 * auto-accept invitations, external messaging & spaces, file sharing limits, and third-party Chat apps.
 */

export function ChatPolicyPanel() {
  const t = useT();
  const [policy, setPolicy] = useState<ChatPolicyView>();
  const [historyDefault, setHistoryDefault] = useState<HistoryDefault>("on");
  const [historyDefaultLocked, setHistoryDefaultLocked] = useState(false);
  const [messageExpiryDays, setMessageExpiryDays] = useState(0);
  const [autoAcceptInvitations, setAutoAcceptInvitations] = useState(true);
  const [externalMessaging, setExternalMessaging] = useState<ExternalPolicy>("anyone");
  const [externalSpaces, setExternalSpaces] = useState<ExternalPolicy>("anyone");
  const [fileSharing, setFileSharing] = useState<FileSharingPolicy>("all");
  const [externalFileSharing, setExternalFileSharing] = useState(true);
  const [thirdPartyApps, setThirdPartyApps] = useState<ThirdPartyAppsPolicy>("allowed");
  const [allowlistText, setAllowlistText] = useState("");
  const [saving, setSaving] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [confirmingSweep, setConfirmingSweep] = useState(false);
  const [saved, setSaved] = useState("");
  const [sweepResult, setSweepResult] = useState<RetentionSweepResult>();
  const [error, setError] = useState("");

  const apply = useCallback((loaded: ChatPolicyView) => {
    setPolicy(loaded);
    setHistoryDefault(loaded.historyDefault);
    setHistoryDefaultLocked(loaded.historyDefaultLocked);
    setMessageExpiryDays(loaded.messageExpiryDays);
    setAutoAcceptInvitations(loaded.autoAcceptInvitations);
    setExternalMessaging(loaded.externalMessaging);
    setExternalSpaces(loaded.externalSpaces);
    setFileSharing(loaded.fileSharing);
    setExternalFileSharing(loaded.externalFileSharing);
    setThirdPartyApps(loaded.thirdPartyApps);
    setAllowlistText(loaded.thirdPartyAppsAllowlist.join(", "));
  }, []);

  useEffect(() => {
    void chatApi.policy().then(apply, (failure) => setError(errorText(failure)));
  }, [apply]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setSaved("");
    try {
      const updated = await chatApi.updatePolicy({
        historyDefault,
        historyDefaultLocked,
        messageExpiryDays: Math.max(0, Math.floor(Number(messageExpiryDays) || 0)),
        autoAcceptInvitations,
        externalMessaging,
        externalSpaces,
        fileSharing,
        externalFileSharing,
        thirdPartyApps,
        thirdPartyAppsAllowlist: allowlistText.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean),
      });
      apply(updated);
      setSaved(t("chat.policy.saved"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  async function runSweep(dryRun: boolean) {
    setSweeping(true);
    setConfirmingSweep(false);
    setError("");
    try {
      setSweepResult(await chatApi.retentionSweep(dryRun));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSweeping(false);
    }
  }

  return <section className="ch-policy-panel" aria-labelledby="ch-policy-heading">
    <h2 id="ch-policy-heading">{t("chat.policy.title")}</h2>
    <p className="ad-lead">{t("chat.policy.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {saved && <p className="ad-message" role="status">{saved}</p>}
    <form className="ch-policy-form" onSubmit={(event) => void save(event)}>
      <div className="ch-policy-grid">
        <label className="ch-policy-field">
          <span>{t("chat.policy.historyDefault")}</span>
          <select value={historyDefault} onChange={(event) => setHistoryDefault(event.target.value as HistoryDefault)}>
            <option value="on">{t("chat.policy.historyOn")}</option>
            <option value="off">{t("chat.policy.historyOff")}</option>
          </select>
        </label>
        <label className="ch-policy-check">
          <input type="checkbox" checked={historyDefaultLocked} onChange={(event) => setHistoryDefaultLocked(event.target.checked)}/>
          <span>{t("chat.policy.historyLocked")}</span>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.messageExpiryDays")}</span>
          <input type="number" min={0} step={1} value={messageExpiryDays} onChange={(event) => setMessageExpiryDays(Number(event.target.value))}/>
        </label>
        <label className="ch-policy-check">
          <input type="checkbox" checked={autoAcceptInvitations} onChange={(event) => setAutoAcceptInvitations(event.target.checked)}/>
          <span>{t("chat.policy.autoAcceptInvitations")}</span>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.externalMessaging")}</span>
          <select value={externalMessaging} onChange={(event) => setExternalMessaging(event.target.value as ExternalPolicy)}>
            <option value="anyone">{t("chat.policy.externalAnyone")}</option>
            <option value="trusted_domains">{t("chat.policy.externalTrusted")}</option>
            <option value="off">{t("chat.policy.externalOff")}</option>
          </select>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.externalSpaces")}</span>
          <select value={externalSpaces} onChange={(event) => setExternalSpaces(event.target.value as ExternalPolicy)}>
            <option value="anyone">{t("chat.policy.externalAnyone")}</option>
            <option value="trusted_domains">{t("chat.policy.externalTrusted")}</option>
            <option value="off">{t("chat.policy.externalOff")}</option>
          </select>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.fileSharing")}</span>
          <select value={fileSharing} onChange={(event) => setFileSharing(event.target.value as FileSharingPolicy)}>
            <option value="all">{t("chat.policy.fileSharingAll")}</option>
            <option value="internal_only">{t("chat.policy.fileSharingInternalOnly")}</option>
            <option value="off">{t("chat.policy.fileSharingOff")}</option>
          </select>
        </label>
        <label className="ch-policy-check">
          <input type="checkbox" checked={externalFileSharing} onChange={(event) => setExternalFileSharing(event.target.checked)}/>
          <span>{t("chat.policy.externalFileSharing")}</span>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.thirdPartyApps")}</span>
          <select value={thirdPartyApps} onChange={(event) => setThirdPartyApps(event.target.value as ThirdPartyAppsPolicy)}>
            <option value="allowed">{t("chat.policy.appsAllowed")}</option>
            <option value="trusted_only">{t("chat.policy.appsTrustedOnly")}</option>
            <option value="off">{t("chat.policy.appsOff")}</option>
          </select>
        </label>
        <label className="ch-policy-field">
          <span>{t("chat.policy.thirdPartyAppsAllowlist")}</span>
          <input type="text" value={allowlistText} placeholder={t("chat.policy.thirdPartyAppsAllowlistHint")} onChange={(event) => setAllowlistText(event.target.value)}/>
        </label>
      </div>
      {policy?.trustedDomainsOnly && <p className="ch-policy-note">{t("chat.policy.trustedDomainsActive")}</p>}
      {policy?.identityAppAccess === "trusted" && <p className="ch-policy-note">{t("chat.policy.identityTrustedAppsActive")}</p>}
      <div className="ch-policy-actions">
        <button type="submit" className="ad-button primary" disabled={saving || !policy}>{saving ? t("chat.policy.saving") : t("chat.policy.save")}</button>
        <button type="button" className="ad-button" disabled={sweeping} onClick={() => void runSweep(true)}>{t("chat.policy.previewSweep")}</button>
        {confirmingSweep ? <>
          <span className="ch-policy-note">{t("chat.policy.confirmSweepPrompt")}</span>
          <button type="button" className="ad-button primary" disabled={sweeping} onClick={() => void runSweep(false)}>{t("chat.policy.confirmSweep")}</button>
          <button type="button" className="ad-button" disabled={sweeping} onClick={() => setConfirmingSweep(false)}>{t("chat.cancel")}</button>
        </> : <button type="button" className="ad-button" disabled={sweeping} onClick={() => setConfirmingSweep(true)}>{t("chat.policy.runSweep")}</button>}
        <a className="ad-link" href="#/admin/p/console.retention">{t("chat.policy.openRetention")}</a>
      </div>
    </form>
    {sweepResult && <p className="ad-message" role="status">
      {t(sweepResult.dryRun ? "chat.policy.sweepPreviewResult" : "chat.policy.sweepResult", {
        checked: sweepResult.checked,
        removed: sweepResult.removed,
        holds: sweepResult.preservedByHold,
        rules: sweepResult.preservedByRule,
      })}
    </p>}
  </section>;
}
