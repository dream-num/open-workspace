import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import type { MailAccessPolicy, MailAppPassword } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./vacation.css";

export default function ClientAccessDialog({ mailbox, onClose }: { mailbox: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [policy, setPolicy] = useState<MailAccessPolicy>();
  const [appPasswords, setAppPasswords] = useState<MailAppPassword[]>([]);
  const [passwordName, setPasswordName] = useState("");
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const [createdSecret, setCreatedSecret] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => {
      setCreatedSecret(undefined);
      element?.close();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setError("");
    setPasswordError("");
    setCreatedSecret(undefined);
    void Promise.all([
      mailApi.accessPolicy({ mailbox }),
      mailApi.appPasswords().catch(() => [] as MailAppPassword[]),
    ]).then(
      ([policyValue, listValue]) => {
        if (!active) return;
        setPolicy(policyValue);
        setAppPasswords(listValue);
      },
      failure => { if (active) setError(errorText(failure)); },
    );
    return () => { active = false; };
  }, [mailbox]);

  function handleClose() {
    setCreatedSecret(undefined);
    setCopied(false);
    onClose();
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = passwordName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setPasswordError("");
    setCopied(false);
    try {
      const created = await mailApi.createAppPassword(trimmed);
      setAppPasswords(current => [created.appPassword, ...current]);
      setCreatedSecret(created.secret);
      setPasswordName("");
    } catch (failure) {
      setPasswordError(errorText(failure));
    } finally {
      setCreating(false);
    }
  }

  async function handleCopySecret() {
    if (!createdSecret) return;
    try {
      await navigator.clipboard?.writeText(createdSecret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id);
    setPasswordError("");
    try {
      await mailApi.revokeAppPassword(id);
      setAppPasswords(current => current.filter(item => item.id !== id));
    } catch (failure) {
      setPasswordError(errorText(failure));
    } finally {
      setRevokingId(undefined);
    }
  }

  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-client-access-title"
    onCancel={event => { event.preventDefault(); handleClose(); }}>
    <header><h2 id="ml-client-access-title">{t("mail.access.title")}</h2>
      <button type="button" className="ml-round" onClick={handleClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <div className="ml-vacation-body">
      <p>{t("mail.access.help", { mailbox })}</p>
      {!policy && !error && <LoadingBar label={t("mail.web.loading")}/>}
      {error && <p role="alert">{error}</p>}
      {policy && <div className="ml-access-sections">
        <section className="ml-access-card" aria-label={t("mail.access.imapHeading")}>
          <header>
            <h3>{t("mail.access.imapHeading")}</h3>
            <span className={`ml-access-badge ${policy.imap.enabled ? "enabled" : "disabled"}`}>
              {t(policy.imap.enabled ? "mail.access.enabled" : "mail.access.disabled")}
            </span>
          </header>
          {policy.imap.enabled ? <dl className="ml-preview-head">
            <dt>{t("mail.add.host")}</dt><dd>{policy.imap.host || t("mail.access.hostNotSet")}</dd>
            <dt>{t("mail.add.port")}</dt><dd>{policy.imap.port}</dd>
            <dt>{t("mail.add.security")}</dt><dd>{policy.imap.security.toUpperCase()}</dd>
            <dt>{t("mail.add.user")}</dt><dd>{policy.imap.username || mailbox}</dd>
          </dl> : <p className="ml-why" role="status">{policy.imap.reason || t("mail.access.imapDisabledNote")}</p>}
          <p className="ml-muted">{policy.imap.guidance}</p>
        </section>
        <section className="ml-access-card" aria-label={t("mail.access.popHeading")}>
          <header>
            <h3>{t("mail.access.popHeading")}</h3>
            <span className={`ml-access-badge ${policy.pop.enabled ? "enabled" : "disabled"}`}>
              {t(policy.pop.enabled ? "mail.access.enabled" : "mail.access.disabled")}
            </span>
          </header>
          {policy.pop.enabled ? <dl className="ml-preview-head">
            <dt>{t("mail.add.host")}</dt><dd>{policy.pop.host || t("mail.access.hostNotSet")}</dd>
            <dt>{t("mail.add.port")}</dt><dd>{policy.pop.port}</dd>
            <dt>{t("mail.add.security")}</dt><dd>{policy.pop.security.toUpperCase()}</dd>
            <dt>{t("mail.add.user")}</dt><dd>{policy.pop.username || mailbox}</dd>
          </dl> : <p className="ml-why" role="status">{policy.pop.reason || t("mail.access.popDisabledNote")}</p>}
          <p className="ml-muted">{policy.pop.guidance}</p>
        </section>
        <section className="ml-access-card" aria-label={t("mail.access.smtpHeading")}>
          <header><h3>{t("mail.access.smtpHeading")}</h3></header>
          <dl className="ml-preview-head">
            <dt>{t("mail.add.host")}</dt><dd>{policy.smtp.host || t("mail.access.hostNotSet")}</dd>
            <dt>{t("mail.add.port")}</dt><dd>{policy.smtp.port}</dd>
            <dt>{t("mail.add.security")}</dt><dd>{policy.smtp.security.toUpperCase()}</dd>
            <dt>{t("mail.add.user")}</dt><dd>{mailbox}</dd>
          </dl>
        </section>
        <section className="ml-access-card" aria-label={t("mail.access.appPasswords.heading")}>
          <header><h3>{t("mail.access.appPasswords.heading")}</h3></header>
          <p className="ml-muted">{t("mail.access.appPasswords.help")}</p>
          {!policy.imap.enabled && !policy.pop.enabled ? (
            <p className="ml-why" role="status">{t("mail.access.appPasswords.disabledNote")}</p>
          ) : (
            <form className="ml-access-app-form" onSubmit={handleCreate}>
              <label htmlFor="ml-app-password-name">{t("mail.access.appPasswords.nameLabel")}</label>
              <div className="ml-access-app-row">
                <input
                  id="ml-app-password-name"
                  type="text"
                  maxLength={80}
                  value={passwordName}
                  onChange={event => setPasswordName(event.target.value)}
                  placeholder={t("mail.access.appPasswords.namePlaceholder")}
                />
                <button type="submit" className="ml-primary" disabled={creating || !passwordName.trim()}>
                  {creating ? t("mail.access.appPasswords.creating") : t("mail.access.appPasswords.createButton")}
                </button>
              </div>
            </form>
          )}
          {passwordError && <p role="alert">{passwordError}</p>}
          {createdSecret && (
            <div className="ml-access-secret" role="status">
              <p>{t("mail.access.appPasswords.secretBanner")}</p>
              <div className="ml-access-app-row">
                <code>{createdSecret}</code>
                <button type="button" className="ml-text-button" onClick={handleCopySecret}>
                  {copied ? t("mail.access.appPasswords.copied") : t("mail.access.appPasswords.copy")}
                </button>
              </div>
            </div>
          )}
          {appPasswords.length === 0 ? (
            <p className="ml-muted">{t("mail.access.appPasswords.empty")}</p>
          ) : (
            <ul className="ml-access-app-list">
              {appPasswords.map(item => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <span className="ml-muted"> · {t("mail.access.appPasswords.prefix", { prefix: item.prefix })}</span>
                  </div>
                  <button
                    type="button"
                    className="ml-text-button"
                    disabled={revokingId === item.id}
                    onClick={() => void handleRevoke(item.id)}
                  >
                    {t("mail.access.appPasswords.revoke")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>}
    </div>
    <footer>
      <button type="button" className="ml-text-button" onClick={handleClose}>{t("mail.read.close")}</button>
    </footer>
  </dialog>;
}
