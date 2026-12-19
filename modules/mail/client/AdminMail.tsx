import { useOrganizationAdminLink, type AdminPageProps } from "@open-workspace/client-core/admin";
import { MailMember } from "./MailMember";
import { activityCalendar, displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { MailConnectKind, MailConnectionTest, MailDelivery, MailOverview, SharedMailbox } from "@open-workspace/mail-contracts";
import { mailConnectKinds } from "@open-workspace/mail-contracts";
import { serviceAccountCapabilities, type ServiceAccount } from "@open-workspace/core/service-account";
import { importImapProviders } from "@open-workspace/core/mail-import";
import { mailApi } from "./api";
import { DeliverabilityAdmin } from "./AdminDeliverability";
import { ExternalMailPolicy, MailRuleExamples } from "./ExternalMailPolicy";
import { AccessPolicyAdmin, AliasesAdmin, GatewayAdmin, OrgRulesAdmin, SecurityPolicyAdmin } from "./AdminMailPolicies";
import { MailImports } from "./MailImports";
import { MailImportWizard } from "./MailImportWizard";
import { deliveryDetail } from "./delivery";
import { detectMailBrand, iCloudPreset } from "./provider-brands";
import { MailProviderMark } from "./ProviderMark";

/*
 * Admin › Apps › Mail (MAIL-010, MAT-01): how the organization's mail stands, as rows of the console's settings.
 * Before an instance is connected it says "Not configured" and offers the three ways on: the local test, an instance
 * of the organization's own (the settings the console draws under this page), and a production instance by the
 * deployment guide, which comes with E5 and is shown disabled with why. Once connected it shows the state, the address,
 * the domains and the accounts, and tests the connection. Everything goes through Mail's capabilities, so the audit
 * log says who looked and who tested; the instance's credentials never reach this page. From E2 it also gives people
 * mailboxes the instance holds, and makes shared mailboxes with their members' rights (MAIL-010, MAIL-024).
 */

function RetainMailbox({ overview, onChange }: { overview: MailOverview; onChange: () => void }) {
  const t = useT();
  type Binding = NonNullable<MailOverview["bindings"]>[number];
  const [former, setFrom] = useState<Binding>();
  const [next, setTo] = useState<Binding>();
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const bindings = (overview.bindings ?? []).filter(row => !row.retained);
  const id = (row: Binding) => JSON.stringify([row.user, row.address]);
  // A handover can span two search results. Keep the selected address when the next page arrives.
  function options(active: boolean, picked?: Binding) {
    const rows = bindings.filter(row => !!row.active === active);
    if (picked && !rows.some(row => id(row) === id(picked))) rows.unshift(picked);
    return rows.map(row => <option key={id(row)} value={id(row)}>{row.name} ({row.address})</option>);
  }
  async function retain() {
    if (!former || !next || pending) return;
    setPending(true); setNotice("");
    try {
      await callCapability("mail.admin.mailbox.retain", { former: former.user, successor: next.user, address: former.address, via: next.address });
      setFrom(undefined); setTo(undefined); setNotice(t("mail.admin.retainedDone")); onChange();
    } catch (error) { setNotice(errorText(error)); }
    finally { setPending(false); }
  }
  return <details><summary>{t("mail.admin.retain")}</summary>
    <p className="ad-value">{t("mail.admin.retainHelp")}</p>
    <form className="ad-filters ad-audit-filters" onSubmit={event => { event.preventDefault(); void retain(); }}>
      <label className="ad-field">{t("mail.admin.formerMailbox")}<SelectControl className="ad-input" required value={former ? id(former) : ""} onChange={event => setFrom(bindings.find(row => id(row) === event.target.value))}>
        <option value="">{t("mail.admin.choosePerson")}</option>{options(false, former)}</SelectControl></label>
      <label className="ad-field">{t("mail.admin.successorMailbox")}<SelectControl className="ad-input" required value={next ? id(next) : ""} onChange={event => setTo(bindings.find(row => id(row) === event.target.value))}>
        <option value="">{t("mail.admin.choosePerson")}</option>{options(true, next)}</SelectControl></label>
      <button type="submit" className="ad-button" disabled={pending || !former || !next}>{t("mail.admin.retain")}</button>
    </form>{notice && <p role="status">{notice}</p>}
  </details>;
}

/** People's mailboxes: who has which mailbox on the instance, given and taken away here (MAIL-010). */
function PeopleMailboxes({ overview, onChange }: { overview: MailOverview; onChange: () => void }) {
  const t = useT();
  const [user, setUser] = useState("");
  const [address, setAddress] = useState("");
  const [provisionNew, setProvisionNew] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const bind = async (input: { user: string; address: string; bound: boolean }) => {
    setError(""); setNotice("");
    try {
      if (input.bound && provisionNew) {
        await mailApi.createMailbox({ user: input.user, address: input.address });
        setNotice(t("mail.admin.mailboxCreated", { address: input.address }));
      } else {
        await callCapability("mail.admin.binding.set", input);
      }
      onChange(); setAddress("");
    } catch (failure) { setError(errorText(failure)); }
  };
  return <>
    {overview.bindings?.length ? <table className="ad-table ad-records" aria-label={t("mail.admin.people")}>
      <thead><tr><th>{t("mail.admin.person")}</th><th>{t("mail.admin.mailbox")}</th><th/></tr></thead>
      <tbody>{overview.bindings.map((binding) => <tr key={`${binding.user} ${binding.address}`}>
        <td className="ad-record-title">{binding.name}</td><td>{binding.address}{binding.retained && ` · ${t("mail.web.retained")}`}</td>
        <td className="ad-record-status"><button type="button" className="ad-link" onClick={() => void bind({ user: binding.user, address: binding.address, bound: false })}>{t("mail.admin.takeAway")}</button></td>
      </tr>)}</tbody>
    </table> : <div className="ad-value">{t("mail.admin.none")}</div>}
    <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); void bind({ user, address, bound: true }); }}>
      <MailMember label={t("mail.admin.person")} value={user} onChange={setUser}/>
      <label className="ad-field">{t("mail.admin.mailbox")}
        <input className="ad-input" type="email" required value={address} list="mail-admin-addresses" onChange={(event) => setAddress(event.target.value)}/></label>
      <datalist id="mail-admin-addresses">{overview.testMailboxes.map((mailbox) => <option key={mailbox.address} value={mailbox.address}/>)}</datalist>
      <label className="ad-field"><input type="checkbox" checked={provisionNew} onChange={event => setProvisionNew(event.target.checked)}/> {t("mail.admin.provisionNew")}</label>
      <button type="submit" className="ad-button">{t(provisionNew ? "mail.admin.createMailbox" : "mail.admin.give")}</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    <RetainMailbox overview={overview} onChange={onChange}/>
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

function OrganizationSenders({ overview, onChange }: { overview: MailOverview; onChange(): void }) {
  const t = useT();
  const [accounts, setAccounts] = useState<ServiceAccount[]>([]);
  const [account, setAccount] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void callCapability<{ accounts: ServiceAccount[] }>(serviceAccountCapabilities.list.id)
      .then(result => setAccounts(result.accounts.filter(item => item.state === "active" && item.scopes.includes("write"))), cause => setError(errorText(cause)));
  }, []);
  async function bind(serviceAccount: string, address: string, bound: boolean) {
    setBusy(true); setError("");
    try {
      await callCapability("mail.admin.binding.set", { serviceAccount, address, bound });
      setAddress(""); onChange();
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <>
    {overview.serviceSenders?.map(sender => <div className="ad-actions" key={sender.address}>
      <span>{sender.name} · {sender.address}</span>
      <button type="button" className="ad-link" disabled={busy} onClick={() => void bind(sender.serviceAccount, sender.address, false)}>{t("mail.admin.takeAway")}</button>
    </div>)}
    <form className="ad-filters ad-audit-filters" onSubmit={event => { event.preventDefault(); void bind(account, address, true); }}>
      <label className="ad-field">{t("mail.admin.senderAccount")}
        <SelectControl className="ad-input" required value={account} onChange={event => setAccount(event.target.value)}>
          <option value="">{t("mail.admin.chooseSender")}</option>
          {accounts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </SelectControl></label>
      <label className="ad-field">{t("mail.admin.senderAddress")}
        <input className="ad-input" type="email" required value={address} onChange={event => setAddress(event.target.value)}/></label>
      <button className="ad-button" type="submit" disabled={busy || !account || !address}>{t("mail.admin.give")}</button>
    </form>
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/** Shared mailboxes with each member's rights, apart: reading, sending as, managing (MAIL-024). */
function SharedMailboxes({ overview }: { overview: MailOverview }) {
  const t = useT();
  const [shared, setShared] = useState<SharedMailbox[]>();
  const [error, setError] = useState("");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [adding, setAdding] = useState<Record<string, string>>({});
  const [offset, setOffset] = useState(0);
  const [memberOffset, setMemberOffset] = useState(0);
  const [selected, setSelected] = useState("");
  const [roster, setRoster] = useState<SharedMailbox>();
  const [revision, refresh] = useState(0);
  const pageSize = 20;
  useEffect(() => {
    const controller = new AbortController();
    void callCapability<{ shared: SharedMailbox[] }>("mail.shared.list", { summary: true, limit: pageSize + 1, offset }, { signal: controller.signal })
      .then(answer => setShared(answer.shared), cause => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, [offset, revision]);
  useEffect(() => {
    setRoster(undefined);
    if (!selected) return;
    const controller = new AbortController();
    void callCapability<{ shared: SharedMailbox[] }>("mail.shared.list", { address: selected, memberOffset, memberLimit: pageSize }, { signal: controller.signal })
      .then(answer => { if (!controller.signal.aborted) setRoster(answer.shared[0]); }, cause => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, [selected, memberOffset, revision]);
  const run = async (work: () => Promise<unknown>) => {
    setError("");
    try { await work(); refresh(value => value + 1); } catch (failure) {
      const duplicate = failure instanceof CapabilityRefusal && (failure.detail as { reason?: string } | undefined)?.reason === "ALREADY_A_MAILBOX_MEMBER";
      setError(duplicate ? t("mail.admin.alreadyMember") : errorText(failure));
    }
  };
  const set = (mailbox: string, user: string, rights: { read: boolean; sendAs: boolean; manage: boolean; createOnly?: boolean }) =>
    run(() => callCapability("mail.shared.member.set", { mailbox, user, ...rights }));
  const domain = overview.domains[0];
  return <>
    <div className="ad-actions">
      {shared?.slice(0, pageSize).map(mailbox => <button type="button" key={mailbox.address} className="ad-button"
        aria-expanded={selected === mailbox.address} onClick={() => { setSelected(selected === mailbox.address ? "" : mailbox.address); setMemberOffset(0); }}>
        {mailbox.name} &lt;{mailbox.address}&gt;
      </button>)}
      {offset > 0 && <Button variant="text" onClick={() => { setSelected(""); setOffset(offset - pageSize); }}>{t("mail.admin.previousPage")}</Button>}
      {shared && shared.length > pageSize && <Button variant="text" onClick={() => { setSelected(""); setOffset(offset + pageSize); }}>{t("mail.admin.nextPage")}</Button>}
    </div>
    {roster && roster.address === selected && <section key={roster.address} className="ad-edit" aria-label={roster.address}>
      <h4>{roster.name} &lt;{roster.address}&gt;</h4>
      {roster.members.length ? <table className="ad-table ad-records" aria-label={t("mail.admin.membersOf", { address: roster.address })}>
        <thead><tr><th>{t("mail.admin.person")}</th><th>{t("mail.admin.read")}</th><th>{t("mail.admin.sendAs")}</th><th>{t("mail.admin.manage")}</th><th/></tr></thead>
        <tbody>{roster.members.map((member) => <tr key={member.user}>
          <td className="ad-record-title">{member.name}</td>
          {(["read", "sendAs", "manage"] as const).map((right) => <td key={right} data-label={t(`mail.admin.${right}`)}>
            <input type="checkbox" checked={member[right]} aria-label={t(`mail.admin.right.${right}`, { name: member.name })}
              onChange={(event) => void set(roster.address, member.user, { read: member.read, sendAs: member.sendAs, manage: member.manage, [right]: event.target.checked })}/>
          </td>)}
          <td><button type="button" className="ad-link" onClick={() => void set(roster.address, member.user, { read: false, sendAs: false, manage: false })}>{t("mail.admin.removeMember", { name: member.name })}</button></td>
        </tr>)}</tbody>
      </table> : <p className="ad-hint">{t("mail.admin.noMembers")}</p>}
      <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); void set(roster.address, adding[roster.address] ?? "", { read: true, sendAs: false, manage: false, createOnly: true }); }}>
        <MailMember label={t("mail.admin.addMember")} value={adding[roster.address] ?? ""} exclude={roster.members.map(item => item.user)}
          onChange={id => setAdding({ ...adding, [roster.address]: id })}/>
        <button type="submit" className="ad-button">{t("mail.admin.add")}</button>
        <button type="button" className="ad-button" onClick={() => void run(() => callCapability("mail.shared.remove", { mailbox: roster.address }))}>{t("mail.admin.removeShared")}</button>
      </form>
      {memberOffset > 0 && <Button variant="text" onClick={() => setMemberOffset(memberOffset - pageSize)}>{t("mail.admin.previousPage")}</Button>}
      {roster.moreMembers && <Button variant="text" onClick={() => setMemberOffset(memberOffset + pageSize)}>{t("mail.admin.nextPage")}</Button>}
    </section>}
    {shared && !shared.length && <div className="ad-value">{t("mail.admin.none")}</div>}
    <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); void run(async () => { await callCapability("mail.shared.create", { address, name }); setAddress(""); setName(""); }); }}>
      <label className="ad-field">{t("mail.admin.sharedAddress")}
        <input className="ad-input" type="email" required value={address} placeholder={domain ? `support@${domain}` : undefined} onChange={(event) => setAddress(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.sharedName")}
        <input className="ad-input" value={name} onChange={(event) => setName(event.target.value)}/></label>
      <button type="submit" className="ad-button">{t("mail.admin.createShared")}</button>
    </form>
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/**
 * The mailboxes people connect themselves (E3; MAIL-007, MAIL-010): the address to register with the organization's
 * applications at Google and Microsoft, whether each provider is offered and why not, the IMAP servers allowed (all
 * set in the settings below), and who connected which mailbox, with ending all of a person's connections.
 */
function Connected({ connected, onChange }: { connected: NonNullable<MailOverview["connected"]>; onChange: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [allowed, setAllowed] = useState(connected.allowed ?? true);
  const [selectedProviders, setSelectedProviders] = useState<MailConnectKind[]>(
    connected.allowedProviders ?? [...mailConnectKinds],
  );
  useEffect(() => {
    setAllowed(connected.allowed ?? true);
    if (connected.allowedProviders) setSelectedProviders(connected.allowedProviders);
  }, [connected.allowed, connected.allowedProviders]);
  useEffect(() => {
    void mailApi.externalPolicy().then((policy) => {
      setAllowed(policy.allowed);
      setSelectedProviders(policy.providers);
    }, () => undefined);
  }, [connected]);
  const people = [...new Map(connected.accounts.map((account) => [account.user, account.name])).entries()];
  const when = (time: number) => displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" });
  const updatePolicy = async (patch: { allowed?: boolean; providers?: MailConnectKind[] }) => {
    if (busy) return;
    const prevAllowed = allowed;
    const prevProviders = selectedProviders;
    if (patch.allowed !== undefined) setAllowed(patch.allowed);
    if (patch.providers !== undefined) setSelectedProviders(patch.providers);
    setBusy(true); setError(""); setNotice("");
    try {
      const updated = await mailApi.setExternalPolicy(patch);
      setAllowed(updated.allowed);
      setSelectedProviders(updated.providers);
      setNotice(t("mail.admin.saved"));
      onChange();
    } catch (failure) {
      setAllowed(prevAllowed);
      setSelectedProviders(prevProviders);
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const toggleProvider = (provider: MailConnectKind, enabled: boolean) => {
    const next = enabled
      ? [...new Set([...selectedProviders, provider])]
      : selectedProviders.filter((entry) => entry !== provider);
    void updatePolicy({ providers: next });
  };
  const end = async (user: string) => {
    setError("");
    try { await callCapability("mail.admin.account.end", { user }); onChange(); } catch (failure) { setError(errorText(failure)); }
  };
  return <>
    <div className="ad-filters" role="group" aria-label={t("mail.admin.external.policy")}>
      <label className="ad-switch">
        <input type="checkbox" checked={allowed} disabled={busy} onChange={(event) => void updatePolicy({ allowed: event.target.checked })}/>
        <span>{t("mail.admin.external.allow")}</span>
      </label>
      {mailConnectKinds.map((provider) => {
        const brand = detectMailBrand({ provider });
        return <label key={provider} className="ad-switch">
          <input type="checkbox" checked={selectedProviders.includes(provider)} disabled={busy || !allowed}
            onChange={(event) => toggleProvider(provider, event.target.checked)}/>
          {brand && <MailProviderMark brand={brand} size={16}/>}
          <span>{t(`mail.provider.${provider}`)}</span>
        </label>;
      })}
    </div>
    {notice && <p role="status">{notice}</p>}
    <div className="ad-value"><span>{t("mail.admin.redirectUri")}</span> <code className="ad-code">{connected.redirectUri}</code></div>
    <p className="ad-hint">{t("mail.admin.importScopes", { google: importImapProviders.gmail.scope, microsoft: importImapProviders.microsoft.scope })}</p>
    <ul className="ad-source" aria-label={t("mail.admin.providers")}>
      {connected.providers.map((option) => {
        const brand = detectMailBrand({ provider: option.provider });
        let reason = option.reason;
        if (!option.available) {
          if (!allowed || !selectedProviders.includes(option.provider)) reason = t("mail.admin.providerBlocked");
          else if (option.provider === "imap" && !connected.imapServers.length) reason = t("mail.admin.providerNeedsServer");
          else if (option.application === false) reason = t("mail.admin.providerNeedsApp");
        }
        return <li key={option.provider}>
          <span className={`ad-status${option.available ? "" : " not_loaded"}`}>{t(option.available ? "mail.admin.offered" : "mail.admin.notOfferedYet")}</span>{" "}
          {brand && <><MailProviderMark brand={brand} size={16}/>{" "}</>}
          {t(`mail.provider.${option.provider}`)}{option.region ? ` · ${t("mail.admin.region", { region: option.region })}` : ""}{reason && <span> · {reason}</span>}
        </li>;
      })}
    </ul>
    <p className="ad-hint">{connected.imapServers.length ? t("mail.admin.imapServers", { servers: connected.imapServers.join(", ") }) : t("mail.admin.noImapServers")}</p>
    {connected.accounts.length ? <table className="ad-table ad-records" aria-label={t("mail.admin.connectedMailboxes")}>
      <thead><tr><th>{t("mail.admin.person")}</th><th>{t("mail.admin.mailbox")}</th><th>{t("mail.admin.provider")}</th><th>{t("mail.admin.state")}</th><th>{t("mail.admin.external.lastSynced")}</th></tr></thead>
      <tbody>{connected.accounts.map((account) => {
        const brand = detectMailBrand({ provider: account.provider, address: account.address });
        return <tr key={`${account.user} ${account.address}`}>
          <td className="ad-record-title">{account.name}</td><td>{account.address}</td>
          <td>{brand && <><MailProviderMark brand={brand} size={16}/>{" "}</>}{t(`mail.provider.${account.provider}`)}</td>
          <td>{t(account.state === "active" ? "mail.admin.working" : "mail.web.reconnectNeeded")}</td>
          <td data-label={t("mail.admin.external.lastSynced")}>{account.sync?.lastSyncedAt ? when(account.sync.lastSyncedAt) : t("mail.web.notSyncedYet")}</td>
        </tr>;
      })}</tbody>
    </table> : <div className="ad-value">{t("mail.admin.none")}</div>}
    {people.length > 0 && <div className="ad-actions">{people.map(([user, name]) => <button key={user} type="button" className="ad-button" onClick={() => void end(user)}>{t("mail.admin.endAll", { name })}</button>)}</div>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/**
 * Delivery (E4; MAIL-030, MAT-03): the organization's sent mail found by sender, recipient, Message-ID and dates
 * together, with each recipient's state, the server's answer and the times. The search is audited; nothing of a
 * message is shown, since the records hold none.
 */
function DeliverySearch() {
  const t = useT();
  const locale = useLocale();
  const [form, setForm] = useState({ from: "", recipient: "", messageId: "", after: "", before: "" });
  const [found, setFound] = useState<{ sends: MailDelivery[]; keptDays: number }>();
  const [error, setError] = useState("");
  const [searching, setSearching] = useState(false);
  const when = (time: number) => displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" });
  async function search() {
    setSearching(true);
    setError("");
    const calendar = activityCalendar();
    try {
      const after = calendar.bounds(form.after);
      const before = calendar.bounds(form.before);
      if ((form.after && !after) || (form.before && !before)) {
        setError(t("mail.web.invalidDate"));
        return;
      }
      setFound(await mailApi.deliverySearch({
        ...(form.from.trim() ? { from: form.from.trim() } : {}), ...(form.recipient.trim() ? { recipient: form.recipient.trim() } : {}), ...(form.messageId.trim() ? { messageId: form.messageId.trim() } : {}),
        ...(after ? { after: after.start } : {}), ...(before ? { before: before.end } : {}),
      }));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSearching(false);
    }
  }
  const field = (key: keyof typeof form, label: string, type = "text") => <label className="ad-field">{label}
    <input className="ad-input" type={type} value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })}/></label>;
  const rows = found?.sends.flatMap((send) => send.recipients.map((record) => ({ send, record }))) ?? [];
  return <>
    <form className="ad-filters ad-audit-filters" role="search" aria-label={t("mail.admin.delivery.search")} onSubmit={(event) => { event.preventDefault(); void search(); }}>
      {field("from", t("mail.admin.delivery.from"))}
      {field("recipient", t("mail.admin.delivery.recipient"))}
      {field("messageId", t("mail.admin.delivery.messageId"))}
      {field("after", t("mail.admin.delivery.after"), "date")}
      {field("before", t("mail.admin.delivery.before"), "date")}
      <button type="submit" className="ad-button" disabled={searching}>{t("mail.admin.delivery.find")}</button>
    </form>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {found && (rows.length ? <table className="ad-table ad-records" aria-label={t("mail.admin.delivery.results")}>
      <thead><tr><th>{t("mail.admin.delivery.sent")}</th><th>{t("mail.admin.delivery.from")}</th><th>{t("mail.admin.delivery.recipient")}</th><th>{t("mail.admin.state")}</th><th>{t("mail.admin.delivery.reason")}</th><th>{t("mail.admin.delivery.updated")}</th></tr></thead>
      <tbody>{rows.map(({ send, record }) => <tr key={`${send.send} ${record.recipient}`}>
        <td title={send.messageId}>{when(send.sentAt)}</td><td data-label={t("mail.admin.delivery.from")}>{send.mailbox}</td><td data-label={t("mail.admin.delivery.recipient")}>{record.recipient}</td>
        <td><span className={`ad-status${record.status === "bounced" ? " refused" : record.status === "retrying" || record.status === "queued" ? " not_loaded" : ""}`}>{t(`mail.delivery.${record.status}`)}</span></td>
        <td data-label={t("mail.admin.delivery.reason")}>{record.reason ?? ""}</td><td title={record.queue}>{deliveryDetail(t, record, when)}</td>
      </tr>)}</tbody>
    </table> : <div className="ad-value">{t("mail.admin.delivery.nothing")}</div>)}
    {found && <p className="ad-hint">{t("mail.admin.delivery.kept", { days: found.keptDays })}</p>}
  </>;
}

function Row({ id, title, hint, help, children }: { id: string; title: string; hint: string; help?: ReactNode; children: ReactNode }) {
  return <section className="ad-setting" aria-labelledby={`mail-admin-${id}`}>
    <div className="ad-setting-head"><h3 id={`mail-admin-${id}`}>{title}</h3><p>{hint}</p>{help}</div>
    <div className="ad-setting-body">{children}</div>
  </section>;
}

export default function AdminMail({ panel, settingsRevision }: AdminPageProps) {
  return <MailPanel key={panel} panel={panel} settingsRevision={settingsRevision}/>;
}

function MailPanel({ panel, settingsRevision }: Pick<AdminPageProps, "panel" | "settingsRevision">) {
  const domainsLink = useOrganizationAdminLink("#/admin/p/organization.domains");
  const t = useT();
  const [overview, setOverview] = useState<MailOverview>();
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<MailConnectionTest>();
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, refresh] = useState(0);
  const load = useCallback(() => refresh(value => value + 1), []);
  const pageSize = 20;
  const paged = panel === "mailboxes" || panel === "external" || panel === "migration";
  const view = paged ? panel : "summary";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    const timer = setTimeout(() => {
      void callCapability<MailOverview>("mail.admin.overview.get", { view, query: query.trim(), offset, limit: pageSize }, { signal })
        .then(result => { if (!signal.aborted) setOverview(result); }, failure => { if (!signal.aborted) setError(errorText(failure)); });
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [view, query, offset, revision, settingsRevision]);

  async function test() {
    setTesting(true);
    setError("");
    try {
      setTested(await callCapability<MailConnectionTest>("mail.admin.connection.test"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setTesting(false);
    }
  }

  const state = !overview ? "" : overview.mode === "off" ? t("mail.admin.notConfigured")
    : !overview.configured ? t("mail.admin.incomplete") : overview.ready ? t(overview.mode === "test" ? "mail.admin.runningTest" : "mail.admin.connected") : t("mail.admin.notAnswering");
  return <>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {panel === "overview" && <div className="ad-setup-options">
      <a href="#/admin/p/mail.settings/domains"><strong>{t("mail.admin.tabs.domains")}</strong><span>{t("mail.admin.setupDomain")}</span></a>
      <a href="#/admin/p/mail.settings/external"><strong>{t("mail.admin.tabs.external")}</strong><span>{t("mail.admin.setupExternal")}</span></a>
      <a href="#/admin/p/mail.settings/server"><strong>{t("mail.admin.tabs.server")}</strong><span>{t("mail.admin.setupServer")}</span></a>
    </div>}
    {panel === "domains" && <>
      <ol className="ad-setup-steps">
        <li>{domainsLink ? <>{t("mail.admin.domainAdd")} <a className="ad-link" href={domainsLink}>{t("mail.admin.manageDomains")}</a></> : t("mail.admin.askForDomain")}</li>
        <li>{t("mail.admin.domainVerify")}</li>
        <li>{t("mail.admin.domainRoute")} <a className="ad-link" href="#/admin/p/mail.settings/server">{t("mail.admin.tabs.server")}</a></li>
      </ol>
      <p className="ad-actions"><a className="ad-button" href="#/admin/p/mail.settings/delivery">{t("mail.admin.checkDns")}</a></p>
    </>}
    {!overview && !error && <LoadingBar label={t("mail.admin.loading")}/>}
    {overview && <>
      {panel === "overview" && <>
        <Row id="state" title={t("mail.admin.server")} hint={t("mail.admin.serverHint")}>
          <div className="ad-value"><span className={`ad-status${overview.ready ? "" : overview.mode === "off" ? " not_loaded" : " refused"}`}>{state}</span></div>
          {overview.reason && overview.mode !== "off" && <p className="ad-hint">{overview.reason}</p>}
          {!overview.selfHosted && <p className="ad-hint">{t("mail.admin.notOffered")}</p>}
          {overview.mode !== "off" && <div className="ad-actions">
            <button type="button" className="ad-button" disabled={testing} onClick={() => void test()}>{testing ? t("mail.admin.testing") : t("mail.admin.test")}</button>
          </div>}
          {tested && <ul className="ad-source" aria-label={t("mail.admin.testResults")}>
            {tested.checks.map((check) => <li key={check.step}>
              <span className={`ad-status${check.ok ? "" : " refused"}`}>{t(check.ok ? "mail.admin.passed" : "mail.admin.failed")}</span>{" "}
              {t(`mail.admin.check.${check.step}`)}{check.detail ? `: ${check.detail}` : ""}
            </li>)}
          </ul>}
        </Row>
        {overview.mode !== "off" &&
          <Row id="address" title={t("mail.admin.address")} hint={t("mail.admin.addressHint")}>
            <div className="ad-value">{overview.address ? <code className="ad-code">{overview.address}</code> : t("mail.admin.none")}</div>
            {overview.mode === "test" && <p className="ad-hint">{t("mail.admin.thisMachine")}</p>}
          </Row>}
      </>}
      {panel === "server" && overview.mode === "off" && overview.selfHosted && <details className="ad-section">
        <summary>{t("mail.admin.advanced")}</summary>
        <Row id="connect" title={t("mail.admin.connect")} hint={t("mail.admin.connectHint")}>
          <div className="ad-value">{t("mail.admin.connectHow")}</div>
        </Row>
        <Row id="test" title={t("mail.admin.startTest")} hint={t("mail.admin.startTestHint")}>
          <div className="ad-value"><code className="ad-code">{overview.testCommand}</code></div>
          <p className="ad-hint">{t("mail.admin.startTestThen")}</p>
          <div className="ad-actions"><button type="button" className="ad-button" onClick={load}>{t("mail.admin.checkAgain")}</button></div>
        </Row>
      </details>}
      {panel === "domains" && overview.mode !== "off" &&
        <Row id="domains" title={t("mail.admin.domains")} hint={t("mail.admin.domainsHint")}>
          {overview.verifiedDomains?.length ? <ul className="ad-source" aria-label={t("mail.admin.domains")}>
            {overview.verifiedDomains.map((item) => <li key={item.domain}>
              <span>{item.domain}</span>{" "}
              <span className={`ad-status${item.verified ? "" : " not_loaded"}`}>{t(item.verified ? "mail.admin.domainVerified" : "mail.admin.domainUnverified")}</span>
            </li>)}
          </ul> : overview.domains.length ? <ul className="ad-value" aria-label={t("mail.admin.domains")}>{overview.domains.map((domain) => <li key={domain}>{domain}</li>)}</ul>
            : <div className="ad-value">{t("mail.admin.none")}</div>}
          <p className="ad-hint">{t("mail.admin.accounts", { count: overview.accounts })}{domainsLink && <> · <a href={domainsLink}>{t("mail.admin.manageDomains")}</a></>}</p>
        </Row>}
      {!overview.ready && (panel === "mailboxes" || panel === "migration" || panel === "rules" || panel === "domains") &&
        <p className="ad-message">{t("mail.admin.requiresServer")} <a href="#/admin/p/mail.settings/server">{t("mail.admin.tabs.server")}</a></p>}
      {panel === "external" && <>
        <div className="ad-setup-options">
          <a href="#/admin/p/mail.settings/external?provider=google"><strong>{t("mail.provider.gmail")}</strong><span>{t("mail.admin.googleGuide")}</span></a>
          <a href="#/admin/p/mail.settings/external?provider=microsoft"><strong>{t("mail.provider.microsoft")}</strong><span>{t("mail.admin.microsoftGuide")}</span></a>
          <a href="#/admin/p/mail.settings/external?provider=imap"><strong>{t("mail.brand.icloud")}</strong><span>{t("mail.admin.appleGuide", { imap: iCloudPreset.imap.host, smtp: iCloudPreset.smtp.host })}</span></a>
        </div>
        {overview.connected?.providers.some(option => option.available)
          ? <p className="ad-actions"><a className="ad-button primary" href="#/mail?setup=1">{t("mail.admin.openAdd")}</a></p>
          : <p className="ad-message">{t("mail.admin.needProvider")}</p>}
      </>}
      {paged && (panel === "external" ? Boolean(overview.connected?.accounts.length || query || offset) : overview.ready) &&
        <div className="ad-filters ad-account-filter">
        <input type="search" className="ad-input" maxLength={200} value={query} aria-label={t("mail.admin.findAccount")} placeholder={t("mail.admin.findAccount")}
          onChange={event => { setQuery(event.target.value); setOffset(0); }}/>
        {offset > 0 && <Button variant="outlined" className="ad-button" onClick={() => setOffset(offset - pageSize)}>{t("mail.admin.previousPage")}</Button>}
        {overview.moreAccounts && <Button variant="outlined" className="ad-button" onClick={() => setOffset(offset + pageSize)}>{t("mail.admin.nextPage")}</Button>}
      </div>}
      {panel === "mailboxes" && overview.mode === "test" &&
        <Row id="mailboxes" title={t("mail.admin.testMailboxes")} hint={t("mail.admin.testMailboxesHint")}>
          {overview.testMailboxes.length ? <ul className="ad-value" aria-label={t("mail.admin.testMailboxes")}>
            {overview.testMailboxes.map((mailbox) => <li key={mailbox.address}>{mailbox.name} &lt;{mailbox.address}&gt;</li>)}
          </ul> : <div className="ad-value">{t("mail.admin.none")}</div>}
          <div className="ad-actions"><a className="ad-button" href="#/mail">{t("mail.admin.openWebMail")}</a></div>
        </Row>}
      {panel === "mailboxes" && overview.ready && <>
        <Row id="people" title={t("mail.admin.people")} hint={t("mail.admin.peopleHint")}>
          <PeopleMailboxes overview={overview} onChange={load}/>
        </Row>
        <Row id="senders" title={t("mail.admin.senders")} hint={t("mail.admin.sendersHint")}>
          <OrganizationSenders overview={overview} onChange={load}/>
        </Row>
        <Row id="shared" title={t("mail.admin.shared")} hint={t("mail.admin.sharedHint")}>
          <SharedMailboxes overview={overview}/>
        </Row>
        <Row id="aliases" title={t("mail.admin.aliases.title")} hint={t("mail.admin.aliases.hint")}>
          <AliasesAdmin overview={overview}/>
        </Row>
      </>}
      {panel === "rules" && overview.ready && <>
        <Row id="routing" title={t("mail.routing.title")} hint={t("mail.routing.hint")} help={<MailRuleExamples/>}>
          <ExternalMailPolicy/>
        </Row>
        <Row id="access" title={t("mail.admin.access.title")} hint={t("mail.admin.access.hint")}>
          <AccessPolicyAdmin/>
        </Row>
        <Row id="security" title={t("mail.admin.security.title")} hint={t("mail.admin.security.hint")}>
          <SecurityPolicyAdmin/>
        </Row>
        <Row id="rules" title={t("mail.admin.rules.title")} hint={t("mail.admin.rules.hint")}>
          <OrgRulesAdmin/>
        </Row>
        <Row id="gateway" title={t("mail.admin.gateway.title")} hint={t("mail.admin.gateway.hint")}>
          <GatewayAdmin/>
        </Row>
      </>}
      {panel === "migration" && overview.ready && <>
        <Row id="bulk-import" title={t("mail.import.wizard.title")} hint={t("mail.import.wizard.hint")}>
          <MailImportWizard overview={overview}/>
        </Row>
        <Row id="import" title={t("mail.import.title")} hint={t("mail.import.hint")}>
          <MailImports overview={overview}/>
        </Row>
      </>}
      {panel === "delivery" && overview.ready && <>
        <Row id="delivery" title={t("mail.admin.delivery.title")} hint={t("mail.admin.delivery.hint")}>
          <DeliverySearch/>
        </Row>
      </>}
      {panel === "delivery" &&
        <Row id="deliverability" title={t("mail.admin.deliverability.title")} hint={t("mail.admin.deliverability.hint")}>
          <DeliverabilityAdmin overview={overview}/>
        </Row>}
      {panel === "external" && overview.connected &&
        <Row id="connected" title={t("mail.admin.connected.title")} hint={t("mail.admin.connected.hint")}>
          <Connected connected={overview.connected} onChange={load}/>
        </Row>}
    </>}
  </>;
}
