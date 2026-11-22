import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import type { MailboxView } from "@open-workspace/mail-contracts";
import { capability, mailboxPath } from "./api";

/*
 * Binding a mailbox one already has (MAIL-007, MAIL-025), from the menu of mailboxes: Gmail and Microsoft 365 send the
 * person to sign in there and bring them back with the mailbox bound; a server by IMAP and SMTP takes its addresses
 * and a password made for applications, tested before it is kept; a shared mailbox Microsoft 365 gives the person is
 * opened through their Microsoft 365 mailbox. What the organization has not turned on, the server refuses with why.
 */

/** Sends the person to Google or Microsoft to bind, or bind again, their mailbox. */
export async function startBinding(provider: "gmail" | "microsoft") {
  const { authorizeUrl } = await capability<{ authorizeUrl: string }>("mail.binding.start", { provider, origin: location.origin });
  location.assign(authorizeUrl);
}

export function AddMailbox({ mailboxes, onClose }: { mailboxes: MailboxView[]; onClose: () => void }) {
  const t = useT();
  const [kind, setKind] = useState<"choose" | "imap" | "shared">("choose");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [imap, setImap] = useState({ address: "", login: "", password: "", imapHost: "", imapPort: "993", imapSecurity: "tls", smtpHost: "", smtpPort: "465", smtpSecurity: "tls" });
  const microsoft = mailboxes.filter((mailbox) => mailbox.provider === "microsoft" && mailbox.kind === "personal");
  const [shared, setShared] = useState({ mailbox: microsoft[0]?.id ?? "", address: "" });
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); } catch (error) { setFailure(errorText(error)); setBusy(false); }
  };
  const field = (key: keyof typeof imap, label: string, type = "text") => <label className="ml-form-field">{label}
    <input type={type} value={imap[key]} onChange={(event) => setImap({ ...imap, [key]: event.target.value })} autoComplete={type === "password" ? "new-password" : "off"}/></label>;
  const security = (key: "imapSecurity" | "smtpSecurity", label: string) => <label className="ml-form-field">{label}
    <select value={imap[key]} onChange={(event) => setImap({ ...imap, [key]: event.target.value })}>
      <option value="tls">{t("mail.bind.tls")}</option><option value="starttls">{t("mail.bind.starttls")}</option><option value="none">{t("mail.bind.none")}</option>
    </select></label>;
  return <Modal className="file-dialog ml-dialog" labelledBy="ml-bind-title" onClose={onClose}>
    <h2 id="ml-bind-title">{t("mail.bind.title")}</h2>
    {kind === "choose" && <div className="ml-bind-choices">
      <button type="button" className="ml-outlined" disabled={busy} onClick={() => void run(() => startBinding("gmail"))}>{t("mail.provider.gmail")}</button>
      <button type="button" className="ml-outlined" disabled={busy} onClick={() => void run(() => startBinding("microsoft"))}>{t("mail.provider.microsoft")}</button>
      <button type="button" className="ml-outlined" onClick={() => setKind("imap")}>{t("mail.provider.imap")}</button>
      {microsoft.length > 0 && <button type="button" className="ml-outlined" onClick={() => setKind("shared")}>{t("mail.bind.sharedMicrosoft")}</button>}
    </div>}
    {kind === "imap" && <form onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const made = await capability<{ mailbox: string }>("mail.binding.imap", {
          address: imap.address, ...(imap.login ? { login: imap.login } : {}), password: imap.password, imapHost: imap.imapHost, imapPort: Number(imap.imapPort), imapSecurity: imap.imapSecurity,
          smtpHost: imap.smtpHost, smtpPort: Number(imap.smtpPort), smtpSecurity: imap.smtpSecurity,
        });
        location.assign(mailboxPath({ id: made.mailbox }));
        location.reload();
      });
    }}>
      {field("address", t("mail.bind.address"))}
      {field("login", t("mail.bind.login"))}
      {field("password", t("mail.bind.password"), "password")}
      <p className="ml-hint">{t("mail.bind.passwordNote")}</p>
      <div className="ml-pair">{field("imapHost", t("mail.bind.imapHost"))}{field("imapPort", t("mail.bind.port"))}{security("imapSecurity", t("mail.bind.security"))}</div>
      <div className="ml-pair">{field("smtpHost", t("mail.bind.smtpHost"))}{field("smtpPort", t("mail.bind.port"))}{security("smtpSecurity", t("mail.bind.security"))}</div>
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("mail.cancel")}</button>
        <button className="text-button" disabled={busy || !imap.address || !imap.password || !imap.imapHost || !imap.smtpHost}>{t("mail.bind.add")}</button>
      </div>
    </form>}
    {kind === "shared" && <form onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const made = await capability<{ mailbox: string }>("mail.binding.shared", shared);
        location.assign(mailboxPath({ id: made.mailbox }));
        location.reload();
      });
    }}>
      <label className="ml-form-field">{t("mail.bind.through")}
        <select value={shared.mailbox} onChange={(event) => setShared({ ...shared, mailbox: event.target.value })}>
          {microsoft.map((mailbox) => <option key={mailbox.id} value={mailbox.id}>{mailbox.address}</option>)}
        </select></label>
      <label className="ml-form-field">{t("mail.bind.sharedAddress")}<input value={shared.address} onChange={(event) => setShared({ ...shared, address: event.target.value })}/></label>
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("mail.cancel")}</button>
        <button className="text-button" disabled={busy || !shared.address}>{t("mail.bind.add")}</button>
      </div>
    </form>}
    {kind === "choose" && <>
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("mail.cancel")}</button></div>
    </>}
  </Modal>;
}
