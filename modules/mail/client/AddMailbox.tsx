import { useEffect, useRef, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Mail, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { Mailbox, MailConnectOption, MailSecurity, MailSharedCandidate } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import {
  detectMailBrand,
  IMAP_PREVIEW_BRANDS,
  IMAP_PROVIDER_PRESETS,
  mailBrandLabelKey,
  presetForAddress,
  type MailImapPreset,
} from "./provider-brands";
import { MailProviderMark } from "./ProviderMark";

/*
 * Adding a mailbox one already has (E3; MAIL-007, MAIL-025): Gmail and Microsoft 365 by signing in there through the
 * organization's application, which sends the person back to Web Mail; any other by IMAP and SMTP with a password made
 * for applications, which goes to the server once and is never shown again, or by signing in at the servers' sign-in
 * service where the organization set one; a mailbox Microsoft 365 shares with the person, through their own, picked from
 * those Microsoft says they may open or typed; and a mailbox delegated to them in Gmail, by its address. A provider the
 * organization does not offer is shown disabled with why (COM-08).
 */

interface Server { host: string; port: string; security: MailSecurity }

export function AddMailbox({ options, mailboxes, reconnect, onClose, onAdded }: {
  options: MailConnectOption[]; mailboxes: Mailbox[]; reconnect?: Mailbox;
  onClose: () => void; onAdded: (address: string) => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const [kind, setKind] = useState<"choose" | "imap" | "shared" | "delegated">(reconnect?.provider === "imap" ? "imap" : "choose");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ address: reconnect?.address ?? "", name: "", user: "", password: "" });
  const [imap, setImap] = useState<Server>({ host: "", port: "993", security: "tls" });
  const [smtp, setSmtp] = useState<Server>({ host: "", port: "465", security: "tls" });
  const microsoft = mailboxes.filter((mailbox) => mailbox.provider === "microsoft" && mailbox.kind === "personal" && mailbox.state !== "reconnect");
  const gmail = mailboxes.filter((mailbox) => mailbox.provider === "gmail" && mailbox.kind === "personal" && mailbox.state !== "reconnect");
  const [via, setVia] = useState(microsoft[0]?.address ?? "");
  const [shared, setShared] = useState("");
  const option = (provider: MailConnectOption["provider"]) => options.find((entry) => entry.provider === provider);
  // How an IMAP server is signed in to: a password for applications, or the organization's sign-in service where it set one.
  const [method, setMethod] = useState<"password" | "oauth">("password");
  const oauth = Boolean(option("imap")?.oauth);
  // The shared mailboxes Microsoft 365 lets the person open, asked for through the mailbox chosen.
  const [found, setFound] = useState<MailSharedCandidate[] | undefined>();
  useEffect(() => {
    if (kind !== "shared" || !via) return;
    let current = true;
    setFound(undefined);
    mailApi.findShared(via).then((answer) => { if (current) setFound(answer.mailboxes); }, (failure) => { if (current) { setFound([]); setProblem(errorText(failure)); } });
    return () => { current = false; };
  }, [kind, via]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem("");
    try { await work(); } catch (failure) { setProblem(errorText(failure)); } finally { setBusy(false); }
  };
  const signIn = (provider: "gmail" | "microsoft") => run(async () => {
    const { authorizationUrl } = await mailApi.connect(provider, reconnect?.provider === provider ? reconnect.address : undefined);
    location.assign(authorizationUrl);
  });
  const servers = () => ({ imap: { host: imap.host.trim(), port: Number(imap.port), security: imap.security }, smtp: { host: smtp.host.trim(), port: Number(smtp.port), security: smtp.security } });
  const addImap = (event: FormEvent) => {
    event.preventDefault();
    if (method === "oauth") {
      void run(async () => {
        const { authorizationUrl } = await mailApi.connectImap({
          address: form.address.trim(), ...(form.name.trim() ? { name: form.name.trim() } : {}), ...(form.user.trim() ? { user: form.user.trim() } : {}), ...servers(),
        });
        location.assign(authorizationUrl);
      });
      return;
    }
    void run(async () => {
      const { account } = await mailApi.addImap({
        address: form.address.trim(), ...(form.name.trim() ? { name: form.name.trim() } : {}), ...(form.user.trim() ? { user: form.user.trim() } : {}), password: form.password,
        imap: { host: imap.host.trim(), port: Number(imap.port), security: imap.security }, smtp: { host: smtp.host.trim(), port: Number(smtp.port), security: smtp.security },
      });
      // The password is not kept in the page once the server has it.
      setForm({ ...form, password: "" });
      onAdded(account.address);
    });
  };
  const addShared = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => { onAdded((await mailApi.addShared(via, shared.trim())).account.address); });
  };
  const openFound = (address: string) => void run(async () => { onAdded((await mailApi.addShared(via, address)).account.address); });
  const choose = (next: "shared" | "delegated") => {
    setVia((next === "shared" ? microsoft : gmail)[0]?.address ?? "");
    setShared("");
    setKind(next);
  };
  const server = (label: string, value: Server, change: (value: Server) => void, ports: [string, string]) => <fieldset className="ml-servers">
    <legend>{label}</legend>
    <label className="ml-option"><span>{t("mail.add.host")}</span><input required value={value.host} onChange={(event) => change({ ...value, host: event.target.value })}/></label>
    <label className="ml-option"><span>{t("mail.add.port")}</span><input required inputMode="numeric" pattern="[0-9]{1,5}" value={value.port} onChange={(event) => change({ ...value, port: event.target.value })}/></label>
    <label className="ml-option"><span>{t("mail.add.security")}</span>
      <SelectControl value={value.security} onChange={(event) => {
        const security = event.target.value as MailSecurity;
        change({ ...value, security, port: security === "tls" ? ports[0] : security === "starttls" ? ports[1] : value.port });
      }}>
        <option value="tls">{t("mail.add.tls")}</option><option value="starttls">{t("mail.add.starttls")}</option><option value="none">{t("mail.add.none")}</option>
      </SelectControl></label>
  </fieldset>;

  const detectedBrand = detectMailBrand({ address: form.address, host: imap.host.trim() || smtp.host.trim() });
  const applyPreset = (preset: MailImapPreset) => {
    setImap({ ...preset.imap });
    setSmtp({ ...preset.smtp });
  };
  const onAddressChange = (nextAddress: string) => {
    setForm({ ...form, address: nextAddress });
    if (!imap.host.trim() && !smtp.host.trim()) {
      const matched = presetForAddress(nextAddress);
      if (matched) applyPreset(matched);
    }
  };

  return <dialog ref={dialog} className="ml-dialog ml-add-mailbox" onCancel={onClose}
    aria-label={t(reconnect ? "mail.add.reconnectTitle" : "mail.add.title")}>
    <header><h2>{t(reconnect ? "mail.add.reconnectTitle" : "mail.add.title")}</h2>
      <button type="button" className="ml-round" aria-label={t("mail.add.close")} title={t("mail.add.close")} onClick={onClose}><X size={20}/></button></header>
    {reconnect && <p className="ml-why">{t("mail.add.reconnectHint", { address: reconnect.address })}</p>}
    {kind === "choose" && <div className="ml-providers">
      {(["gmail", "microsoft"] as const).filter((provider) => !reconnect || reconnect.provider === provider).map((provider) => {
        const state = option(provider);
        return <div key={provider}>
          <button type="button" className="ml-outlined ml-provider-btn" disabled={busy || !state?.available} aria-describedby={state?.available ? undefined : `ml-why-${provider}`} onClick={() => void signIn(provider)}>
            <MailProviderMark brand={provider} size={20}/>
            <span>{t(`mail.add.${provider}`)}</span></button>
          {!state?.available && <p className="ml-why" id={`ml-why-${provider}`}>{state?.reason ?? t("mail.add.notOffered")}</p>}
        </div>;
      })}
      {!reconnect && <div>
        <button type="button" className="ml-outlined ml-provider-btn" disabled={!option("imap")?.available} aria-describedby={option("imap")?.available ? undefined : "ml-why-imap"} onClick={() => setKind("imap")}>
          <Mail size={20} aria-hidden="true"/>
          <span>{t("mail.add.imap")}</span></button>
        {option("imap")?.available ? <div className="ml-provider-preview-strip" aria-hidden="true">
          {IMAP_PREVIEW_BRANDS.map((brand) => <MailProviderMark key={brand} brand={brand} size={16}/>)}
        </div>
          : <p className="ml-why" id="ml-why-imap">{option("imap")?.reason ?? t("mail.add.notOffered")}</p>}
      </div>}
      {!reconnect && microsoft.length > 0 && <div>
        <button type="button" className="ml-outlined ml-provider-btn" onClick={() => choose("shared")}>
          <MailProviderMark brand="microsoft" size={18}/>
          <span>{t("mail.add.shared")}</span></button>
      </div>}
      {!reconnect && gmail.length > 0 && <div>
        <button type="button" className="ml-outlined ml-provider-btn" onClick={() => choose("delegated")}>
          <MailProviderMark brand="gmail" size={18}/>
          <span>{t("mail.add.delegated")}</span></button>
      </div>}
    </div>}
    {kind === "imap" && <form className="ml-add-form" onSubmit={addImap} aria-label={t("mail.add.imap")}>
      {!reconnect && <div className="ml-imap-presets" role="group" aria-label={t("mail.add.presets")}>
        <span className="ml-imap-presets-label">{t("mail.add.presets")}</span>
        <div className="ml-imap-presets-list">
          {IMAP_PROVIDER_PRESETS.map((preset) => {
            const active = imap.host.trim().toLowerCase() === preset.imap.host;
            return <Button key={preset.brand} size="sm" variant="outlined" active={active} className={`ml-imap-preset${active ? " active" : ""}`}
              onClick={() => applyPreset(preset)}>
              <MailProviderMark brand={preset.brand} size={16}/>
              <span>{t(preset.labelKey)}</span>
            </Button>;
          })}
        </div>
      </div>}
      {detectedBrand && <div className="ml-detected-provider" role="status">
        <MailProviderMark brand={detectedBrand} size={20}/>
        <span>{t("mail.add.detectedProvider", { provider: t(mailBrandLabelKey(detectedBrand)) })}</span>
      </div>}
      <label className="ml-option"><span>{t("mail.add.address")}</span><input type="email" required readOnly={Boolean(reconnect)} value={form.address} onChange={(event) => onAddressChange(event.target.value)}/></label>
      {!reconnect && <label className="ml-option"><span>{t("mail.add.name")}</span><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })}/></label>}
      <label className="ml-option"><span>{t("mail.add.user")}</span><input value={form.user} placeholder={form.address} autoComplete="username" onChange={(event) => setForm({ ...form, user: event.target.value })}/></label>
      {oauth && <fieldset className="ml-servers">
        <legend>{t("mail.add.method")}</legend>
        <label className="ml-choice"><input type="radio" name="ml-method" checked={method === "password"} onChange={() => setMethod("password")}/> {t("mail.add.methodPassword")}</label>
        <label className="ml-choice"><input type="radio" name="ml-method" checked={method === "oauth"} onChange={() => setMethod("oauth")}/> {t("mail.add.methodOAuth")}</label>
      </fieldset>}
      {method === "password" ? <>
        <label className="ml-option"><span>{t("mail.add.password")}</span><input type="password" required autoComplete="new-password" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })}/></label>
        <p className="ml-why">{t("mail.add.passwordHint")}</p>
      </> : <p className="ml-why">{t("mail.add.oauthHint")}</p>}
      {server(t("mail.add.imapServer"), imap, setImap, ["993", "143"])}
      {server(t("mail.add.smtpServer"), smtp, setSmtp, ["465", "587"])}
      <div className="ml-option-actions">
        {!reconnect && <button type="button" className="ml-text-button" onClick={() => setKind("choose")}>{t("mail.add.back")}</button>}
        <button type="submit" className="ml-filled" disabled={busy}>{t(busy ? "mail.add.checking" : method === "oauth" ? "mail.add.signIn" : reconnect ? "mail.add.reconnect" : "mail.add.add")}</button>
      </div>
    </form>}
    {(kind === "shared" || kind === "delegated") && <form className="ml-add-form" onSubmit={addShared} aria-label={t(kind === "shared" ? "mail.add.shared" : "mail.add.delegated")}>
      <p className="ml-why">{t(kind === "shared" ? "mail.add.sharedHint" : "mail.add.delegatedHint")}</p>
      <label className="ml-option"><span>{t("mail.add.through")}</span>
        <SelectControl value={via} onChange={(event) => setVia(event.target.value)}>{(kind === "shared" ? microsoft : gmail).map((mailbox) => <option key={mailbox.address} value={mailbox.address}>{mailbox.address}</option>)}</SelectControl></label>
      {kind === "shared" && (found === undefined ? <LoadingBar label={t("mail.add.finding")}/>
        : found.length ? <ul className="ml-found" aria-label={t("mail.add.found")}>
          {found.map((entry) => <li key={entry.address}>
            <span><b>{entry.name ?? entry.address}</b>{entry.name && <> <span className="ml-why">{entry.address}</span></>}</span>
            {entry.opened ? <span className="ml-why">{t("mail.add.opened")}</span>
              : <button type="button" className="ml-text-button" disabled={busy} aria-label={`${t("mail.add.open")} ${entry.address}`} onClick={() => openFound(entry.address)}>{t("mail.add.open")}</button>}
          </li>)}
        </ul> : <p className="ml-why">{t("mail.add.foundNone")}</p>)}
      <label className="ml-option"><span>{t(kind === "shared" ? "mail.add.sharedAddress" : "mail.add.delegatedAddress")}</span><input type="email" required value={shared} onChange={(event) => setShared(event.target.value)}/></label>
      <div className="ml-option-actions">
        <button type="button" className="ml-text-button" onClick={() => setKind("choose")}>{t("mail.add.back")}</button>
        <button type="submit" className="ml-filled" disabled={busy}>{t("mail.add.open")}</button>
      </div>
    </form>}
    {problem && <p className="ml-problem" role="alert">{problem}</p>}
  </dialog>;
}
