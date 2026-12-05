import { useEffect, useRef } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { X } from "@open-workspace/client-core/ui/icons";
import { MailImports } from "./MailImports.tsx";
import { PersonalImportJobs } from "./PersonalImportJobs.tsx";

export default function PersonalImportDialog({ mailbox, onClose }: { mailbox: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="ml-dialog ml-personal-import" aria-labelledby="mail-personal-title" onCancel={onClose}>
    <header><h2 id="mail-personal-title">{t("mail.import.personalTitle")}</h2>
      <button type="button" className="ml-round" aria-label={t("mail.web.dismiss")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="ml-personal-import-body">
      <PersonalImportJobs mailbox={mailbox}/>
      <details className="mail-import-cutover">
        <summary>{t("mail.import.personal.workerToggle")}</summary>
        <MailImports mailbox={mailbox}/>
      </details>
    </div>
  </dialog>;
}
