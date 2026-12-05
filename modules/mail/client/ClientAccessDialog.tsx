import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import type { MailAccessPolicy } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./vacation.css";

export default function ClientAccessDialog({ mailbox, onClose }: { mailbox: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [policy, setPolicy] = useState<MailAccessPolicy>();
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let active = true;
    setError("");
    void mailApi.accessPolicy({ mailbox }).then(
      value => { if (active) setPolicy(value); },
      failure => { if (active) setError(errorText(failure)); },
    );
    return () => { active = false; };
  }, [mailbox]);

  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-client-access-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2 id="ml-client-access-title">{t("mail.access.title")}</h2>
      <button type="button" className="ml-round" onClick={onClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <div className="ml-vacation-body">
      <p>{t("mail.access.help", { mailbox })}</p>
      {!policy && !error && <p role="status">{t("mail.web.loading")}</p>}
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
      </div>}
    </div>
    <footer>
      <button type="button" className="ml-text-button" onClick={onClose}>{t("mail.read.close")}</button>
    </footer>
  </dialog>;
}
