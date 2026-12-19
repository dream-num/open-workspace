import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import type { MailAlias } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./vacation.css";

export default function AliasesDialog({ mailbox, onClose }: { mailbox: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [aliases, setAliases] = useState<MailAlias[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let active = true;
    setError("");
    void mailApi.aliases(mailbox).then(
      list => { if (active) setAliases(list); },
      failure => { if (active) setError(errorText(failure)); },
    );
    return () => { active = false; };
  }, [mailbox]);

  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-aliases-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2 id="ml-aliases-title">{t("mail.aliases.title")}</h2>
      <button type="button" className="ml-round" onClick={onClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <div className="ml-vacation-body">
      <p>{t("mail.aliases.help", { mailbox })}</p>
      {!aliases && !error && <LoadingBar label={t("mail.web.loading")}/>}
      {error && <p role="alert">{error}</p>}
      {aliases && !aliases.length && <p className="ml-muted">{t("mail.aliases.none")}</p>}
      {aliases && aliases.length > 0 && <ul className="ml-found" aria-label={t("mail.aliases.list")}>
        {aliases.map(item => <li key={item.alias}><span>{item.alias}</span><span className="ml-muted">{item.mailbox}</span></li>)}
      </ul>}
    </div>
    <footer>
      <button type="button" className="ml-text-button" onClick={onClose}>{t("mail.read.close")}</button>
    </footer>
  </dialog>;
}
