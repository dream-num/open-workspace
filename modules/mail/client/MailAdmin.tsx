import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Plus, RotateCw, Trash2, Users } from "@open-workspace/client-core/ui/icons";
import { administers } from "@open-workspace/core/organization";
import type { InstanceView, MailboxEntry, SendView } from "@open-workspace/mail-contracts";
import { capability, fullDate } from "./api";
import { ImportTab } from "./ImportTab";
import { ProvidersTab } from "./ProvidersTab";
import "./mail.css";

/*
 * Admin › Apps › Mail (MAIL-010), where Google's Admin console keeps Gmail's settings: Setup with the organization's
 * instance, not configured until the local test is started or an instance connected; Mailboxes, personal and shared,
 * with their members; Delivery, searched per recipient; Providers, the organization's applications at Google and
 * Microsoft and the servers people may bind; Bring mail in. Every action calls the mail module's capabilities, which
 * decide what the reader may do whatever the page shows: the deployment's administrators connect and start instances,
 * an organization's manage its mailboxes.
 */

const tabs = ["setup", "mailboxes", "delivery", "providers", "import"] as const;
type Tab = (typeof tabs)[number];
/** Tabs whose package has not come yet, shown greyed with it named. */
const planned = new Set<Tab>([]);

function useReader() {
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  return { deployment, administers: deployment || administers(principal?.workspace?.role) };
}

export function useRefusal() {
  const t = useT();
  return (error: unknown) => (error instanceof CapabilityRefusal && error.code === "internal" ? t("mail.admin.noServer") : errorText(error));
}

export function useAnswer<T>(id: string, input: object = {}) {
  const refusal = useRefusal();
  const [answer, setAnswer] = useState<T>();
  const [failure, setFailure] = useState("");
  const key = JSON.stringify(input);
  const pass = useRef(0);
  const reload = useCallback(() => {
    const version = ++pass.current;
    capability<T>(id, JSON.parse(key) as object)
      .then((value) => { if (pass.current === version) { setAnswer(value); setFailure(""); } })
      .catch((error: unknown) => { if (pass.current === version) setFailure(refusal(error)); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  useEffect(reload, [reload]);
  return { answer, failure, reload };
}

export function Failure({ text }: { text: string }) {
  return text ? <p className="ad-error" role="alert">{text}</p> : null;
}

export function FormDialog({ title, action, onClose, onSubmit, disabled, children }: {
  title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; disabled?: boolean; children: ReactNode;
}) {
  const t = useT();
  const refusal = useRefusal();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) { setFailure(refusal(error)); setBusy(false); }
  };
  return <Modal className="file-dialog ml-dialog" labelledBy="ml-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="ml-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("mail.cancel")}</button>
        <button className="text-button" disabled={busy || disabled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

export default function MailAdmin({ route }: AdminPageProps) {
  const t = useT();
  const reader = useReader();
  const tab: Tab = (tabs as readonly string[]).includes(route.split("/")[0]) ? route.split("/")[0] as Tab : "setup";
  return <>
    <h1>{t("mail.admin.title")}</h1>
    <p className="ad-lead">{t("mail.admin.lead")}</p>
    <div className="ml-tabs" role="tablist" aria-label={t("mail.admin.title")}>
      {tabs.map((each) => planned.has(each)
        ? <span key={each} role="tab" aria-selected={false} aria-disabled="true" className="ml-tab planned" title={t(`mail.admin.comesWith.${each}`)}>{t(`mail.admin.tab.${each}`)}</span>
        : <a key={each} role="tab" aria-selected={tab === each} className="ml-tab" href={`#/admin/p/mail.admin/${each}`}>{t(`mail.admin.tab.${each}`)}</a>)}
    </div>
    {!reader.administers && <p className="ad-message">{t("mail.admin.notAdministrator")}</p>}
    {reader.administers && tab === "setup" && <SetupTab deployment={reader.deployment}/>}
    {reader.administers && tab === "mailboxes" && <MailboxesTab/>}
    {reader.administers && tab === "delivery" && <DeliveryTab/>}
    {reader.administers && tab === "providers" && <ProvidersTab/>}
    {reader.administers && tab === "import" && <ImportTab/>}
    {reader.administers && planned.has(tab) && <p className="ad-message">{t(`mail.admin.comesWith.${tab}`)}</p>}
  </>;
}

/** Not configured, the local test starting, or the instance with its state and domains (MAIL-010, MAIL-011). */
function SetupTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const instance = useAnswer<InstanceView>("mail.instance.get");
  const [task, setTask] = useState<string>();
  const [failure, setFailure] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [tested, setTested] = useState<string>();
  useEffect(() => {
    if (!task) return;
    const timer = window.setInterval(() => {
      capability<{ state: string; error?: { message: string } }>("workspace.task.get", { id: task }).then((found) => {
        if (!["done", "failed", "cancelled"].includes(found.state)) return;
        window.clearInterval(timer);
        setTask(undefined);
        if (found.state !== "done") setFailure(found.error?.message ?? t("mail.admin.testFailed"));
        instance.reload();
      }).catch(() => undefined);
    }, 700);
    return () => window.clearInterval(timer);
  }, [task]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = () => capability<{ id: string }>("mail.test.start").then((started) => { setFailure(""); setTask(started.id); }).catch((error) => setFailure(refusal(error)));
  const test = () => capability<{ ok: boolean; message?: string }>("mail.instance.test").then((answer) => { setTested(answer.ok ? t("mail.admin.connectionOk") : answer.message ?? ""); instance.reload(); })
    .catch((error) => setFailure(refusal(error)));
  const disconnect = () => capability("mail.instance.disconnect").then(instance.reload).catch((error) => setFailure(refusal(error)));
  const view = instance.answer;
  return <>
    <Failure text={instance.failure || failure}/>
    {view && view.mode === "off" && <section className="ml-setup" aria-label={t("mail.admin.notConfigured")}>
      <p className="ml-state"><span className="ad-status off">{t("mail.admin.notConfigured")}</span></p>
      {!view.available && <p className="ad-message">{t("mail.admin.unavailable")}</p>}
      {view.available && <div className="ml-options">
        <div className="ml-option">
          <h2>{t("mail.admin.localTest")}</h2>
          <p>{t("mail.admin.localTestText")}</p>
          <button type="button" className="ml-filled" onClick={() => void start()} disabled={!deployment || Boolean(task)} title={deployment ? undefined : t("mail.admin.deploymentOnly")}>
            {task ? t("mail.admin.starting") : t("mail.admin.startTest")}
          </button>
          {task && <p className="ml-hint" role="status">{t("mail.admin.startingText")}</p>}
        </div>
        <div className="ml-option">
          <h2>{t("mail.admin.connect")}</h2>
          <p>{t("mail.admin.connectText")}</p>
          <button type="button" className="ml-outlined" onClick={() => setConnecting(true)} disabled={!deployment} title={deployment ? undefined : t("mail.admin.deploymentOnly")}>{t("mail.admin.connectAction")}</button>
        </div>
        <div className="ml-option">
          <h2>{t("mail.admin.production")}</h2>
          <p>{t("mail.admin.productionText")}</p>
        </div>
      </div>}
    </section>}
    {view && view.mode !== "off" && <section className="ml-setup" aria-label={t("mail.admin.instance")}>
      <table className="ad-table ml-facts"><tbody>
        <tr><th scope="row">{t("mail.admin.mode")}</th><td>{t(`mail.admin.mode.${view.mode}`)}</td></tr>
        <tr><th scope="row">{t("mail.admin.address")}</th><td><code>{view.address}</code></td></tr>
        <tr><th scope="row">{t("mail.admin.health")}</th><td>{view.health
          ? <><span className={`ad-status ${view.health.ok ? "on" : "off"}`}>{view.health.ok ? t("mail.admin.healthy") : t("mail.admin.unhealthy")}</span>
            <span className="ml-sub">{view.health.version ? t("mail.admin.version", { version: view.health.version }) : ""} {fullDate(view.health.at, locale)}</span>
            {view.health.message && <span className="ml-sub">{view.health.message}</span>}</>
          : t("mail.admin.notTested")}</td></tr>
        <tr><th scope="row">{t("mail.admin.domains")}</th><td>{view.domains.join(", ") || t("mail.admin.noDomains")}</td></tr>
        {view.testAddresses && <tr><th scope="row">{t("mail.admin.testAddresses")}</th><td>{view.testAddresses.join(", ")} <a className="ml-link" href="#/mail">{t("mail.admin.openMail")}</a></td></tr>}
      </tbody></table>
      <div className="ml-actions">
        <button type="button" className="ml-outlined" onClick={() => void test()}><RotateCw size={18}/>{t("mail.admin.test")}</button>
        {view.mode === "test" && <button type="button" className="ml-outlined" onClick={() => void start()} disabled={!deployment || Boolean(task)}>{task ? t("mail.admin.starting") : t("mail.admin.restartTest")}</button>}
        {deployment && <button type="button" className="ml-text" onClick={() => void disconnect()}>{t("mail.admin.disconnect")}</button>}
      </div>
      {tested && <p className="ml-hint" role="status">{tested}</p>}
      {view.mode === "test" && <p className="ml-hint">{t("mail.admin.testNote")}</p>}
    </section>}
    {connecting && <ConnectDialog onClose={() => setConnecting(false)} onDone={instance.reload}/>}
  </>;
}

function ConnectDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [address, setAddress] = useState("https://");
  const [adminUser, setAdminUser] = useState("admin");
  const [adminSecret, setAdminSecret] = useState("");
  return <FormDialog title={t("mail.admin.connect")} action={t("mail.admin.connectAction")} onClose={onClose} disabled={!adminSecret}
    onSubmit={() => capability("mail.instance.connect", { address, adminUser, adminSecret }).then(onDone)}>
    <label className="ml-form-field">{t("mail.admin.address")}<input value={address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="ml-form-field">{t("mail.admin.adminUser")}<input value={adminUser} onChange={(event) => setAdminUser(event.target.value)}/></label>
    <label className="ml-form-field">{t("mail.admin.adminSecret")}<input type="password" value={adminSecret} onChange={(event) => setAdminSecret(event.target.value)} autoComplete="off"/></label>
    <p className="ml-hint">{t("mail.admin.secretNote")}</p>
  </FormDialog>;
}

interface Member { userId: string; name: string; email?: string }

/** The organization's mailboxes, personal and shared, and who may do what with each (MAIL-024). */
function MailboxesTab() {
  const t = useT();
  const refusal = useRefusal();
  const mailboxes = useAnswer<MailboxEntry[]>("mail.account.list");
  const members = useAnswer<Member[]>("organization.member.list");
  const [making, setMaking] = useState(false);
  const [managing, setManaging] = useState<string>();
  const [failure, setFailure] = useState("");
  const remove = (entry: MailboxEntry) => capability("mail.account.remove", { mailbox: entry.id }).then(mailboxes.reload).catch((error) => setFailure(refusal(error)));
  const chosen = mailboxes.answer?.find((entry) => entry.id === managing);
  return <>
    <div className="ml-heading">
      <p className="ad-message">{t("mail.admin.mailboxesText")}</p>
      <button type="button" className="ml-outlined" onClick={() => setMaking(true)}><Plus size={18}/>{t("mail.admin.createMailbox")}</button>
    </div>
    <Failure text={mailboxes.failure || failure}/>
    {mailboxes.answer && <table className="ad-table" aria-label={t("mail.admin.tab.mailboxes")}>
      <thead><tr><th>{t("mail.admin.address")}</th><th>{t("mail.admin.kind")}</th><th>{t("mail.admin.provider")}</th><th>{t("mail.admin.members")}</th><th/></tr></thead>
      <tbody>{mailboxes.answer.map((entry) => <tr key={entry.id}>
        <td><strong>{entry.address}</strong><span className="ml-sub">{entry.name}</span></td>
        <td>{t(`mail.kind.${entry.kind}`)}{entry.state === "reconnect" && <span className="ad-status off">{t("mail.reconnect")}</span>}</td>
        <td>{t(`mail.provider.${entry.provider}`)}</td>
        <td>{entry.members.map((member) => <span key={member.user} className="ml-sub">{member.name}: {member.owner ? t("mail.admin.owner")
          : [member.rights.read && t("mail.admin.right.read"), member.rights.sendAs && t("mail.admin.right.sendAs"), member.rights.manage && t("mail.admin.right.manage")].filter(Boolean).join(", ")}</span>)}</td>
        <td className="ml-row-actions">
          {entry.kind === "shared" && <button type="button" className="ml-text" onClick={() => setManaging(entry.id)} aria-label={t("mail.admin.manageMembers", { address: entry.address })}><Users size={18}/>{t("mail.admin.membersAction")}</button>}
          <button type="button" className="ml-round small" aria-label={t("mail.admin.removeMailbox", { address: entry.address })} title={t("mail.admin.removeMailboxNote")} onClick={() => void remove(entry)}><Trash2 size={18}/></button>
        </td>
      </tr>)}</tbody>
    </table>}
    {making && <CreateMailbox members={members.answer ?? []} onClose={() => setMaking(false)} onDone={mailboxes.reload}/>}
    {chosen && <MembersDialog entry={chosen} members={members.answer ?? []} onClose={() => setManaging(undefined)} onDone={mailboxes.reload}/>}
  </>;
}

function CreateMailbox({ members, onClose, onDone }: { members: Member[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [kind, setKind] = useState<"personal" | "shared">("shared");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [user, setUser] = useState("");
  return <FormDialog title={t("mail.admin.createMailbox")} action={t("mail.admin.create")} onClose={onClose} disabled={!address || (kind === "personal" && !user)}
    onSubmit={() => capability("mail.account.create", { address, kind, ...(name ? { name } : {}), ...(kind === "personal" ? { user } : {}) }).then(onDone)}>
    <fieldset className="ml-choices"><legend>{t("mail.admin.kind")}</legend>
      <label><input type="radio" name="kind" checked={kind === "shared"} onChange={() => setKind("shared")}/>{t("mail.kind.shared")}</label>
      <label><input type="radio" name="kind" checked={kind === "personal"} onChange={() => setKind("personal")}/>{t("mail.kind.personal")}</label>
    </fieldset>
    <label className="ml-form-field">{t("mail.admin.address")}<input value={address} onChange={(event) => setAddress(event.target.value)} placeholder={t("mail.admin.addressExample")}/></label>
    <label className="ml-form-field">{t("mail.admin.name")}<input value={name} onChange={(event) => setName(event.target.value)}/></label>
    {kind === "personal" && <label className="ml-form-field">{t("mail.admin.person")}
      <select value={user} onChange={(event) => setUser(event.target.value)}>
        <option value="">{t("mail.admin.choosePerson")}</option>
        {members.map((member) => <option key={member.userId} value={member.userId}>{member.name}{member.email ? ` (${member.email})` : ""}</option>)}
      </select></label>}
  </FormDialog>;
}

function MembersDialog({ entry, members, onClose, onDone }: { entry: MailboxEntry; members: Member[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const refusal = useRefusal();
  const [failure, setFailure] = useState("");
  const [adding, setAdding] = useState("");
  const set = (user: string, rights: { read?: boolean; sendAs?: boolean; manage?: boolean }) =>
    capability("mail.member.set", { mailbox: entry.id, user, ...rights }).then(onDone).catch((error) => setFailure(refusal(error)));
  const remove = (user: string) => capability("mail.member.remove", { mailbox: entry.id, user }).then(onDone).catch((error) => setFailure(refusal(error)));
  const others = members.filter((member) => !entry.members.some((known) => known.user === member.userId));
  return <Modal className="file-dialog ml-dialog" labelledBy="ml-members-title" onClose={onClose}>
    <h2 id="ml-members-title">{t("mail.admin.membersOf", { address: entry.address })}</h2>
    <table className="ml-members" aria-label={t("mail.admin.members")}>
      <thead><tr><th>{t("mail.admin.person")}</th><th>{t("mail.admin.right.read")}</th><th>{t("mail.admin.right.sendAs")}</th><th>{t("mail.admin.right.manage")}</th><th/></tr></thead>
      <tbody>{entry.members.map((member) => <tr key={member.user}>
        <td>{member.name}</td>
        {(["read", "sendAs", "manage"] as const).map((right) => <td key={right}><input type="checkbox" checked={member.rights[right]}
          aria-label={t("mail.admin.rightOf", { right: t(`mail.admin.right.${right}`), name: member.name })} onChange={(event) => void set(member.user, { ...member.rights, [right]: event.target.checked })}/></td>)}
        <td><button type="button" className="ml-text" onClick={() => void remove(member.user)}>{t("mail.admin.removeMember")}</button></td>
      </tr>)}</tbody>
    </table>
    <div className="ml-add-member">
      <select aria-label={t("mail.admin.addMember")} value={adding} onChange={(event) => setAdding(event.target.value)}>
        <option value="">{t("mail.admin.choosePerson")}</option>
        {others.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}
      </select>
      <button type="button" className="ml-outlined" disabled={!adding} onClick={() => { void set(adding, { read: true }); setAdding(""); }}>{t("mail.admin.addMember")}</button>
    </div>
    {failure && <p className="error" role="alert">{failure}</p>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("mail.done")}</button></div>
  </Modal>;
}

/** Delivery, searched by sender, recipient, time or Message-ID, each recipient's outcome on its own (MAIL-030). */
function DeliveryTab() {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const [filter, setFilter] = useState({ sender: "", recipient: "", messageId: "" });
  const [found, setFound] = useState<SendView[]>();
  const [failure, setFailure] = useState("");
  const search = (event?: FormEvent) => {
    event?.preventDefault();
    const input = Object.fromEntries(Object.entries(filter).filter(([, value]) => value.trim()));
    capability<SendView[]>("mail.delivery.search", input).then((answer) => { setFound(answer); setFailure(""); }).catch((error) => setFailure(refusal(error)));
  };
  useEffect(() => { search(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <>
    <form className="ml-delivery-search" onSubmit={search} role="search" aria-label={t("mail.admin.searchDelivery")}>
      <label className="ml-form-field">{t("mail.admin.sender")}<input value={filter.sender} onChange={(event) => setFilter({ ...filter, sender: event.target.value })}/></label>
      <label className="ml-form-field">{t("mail.admin.recipient")}<input value={filter.recipient} onChange={(event) => setFilter({ ...filter, recipient: event.target.value })}/></label>
      <label className="ml-form-field">{t("mail.admin.messageId")}<input value={filter.messageId} onChange={(event) => setFilter({ ...filter, messageId: event.target.value })}/></label>
      <button className="ml-filled">{t("mail.search")}</button>
    </form>
    <Failure text={failure}/>
    {found && !found.length && <p className="ad-message">{t("mail.admin.noSends")}</p>}
    {found && found.length > 0 && <table className="ad-table" aria-label={t("mail.admin.tab.delivery")}>
      <thead><tr><th>{t("mail.admin.sent")}</th><th>{t("mail.admin.sender")}</th><th>{t("mail.admin.recipients")}</th></tr></thead>
      <tbody>{found.map((send) => <tr key={send.id}>
        <td>{fullDate(send.createdAt, locale)}<span className="ml-sub">{send.subject}</span><span className="ml-sub"><code>{send.messageId}</code></span></td>
        <td>{send.sender.name}<span className="ml-sub">{t("mail.admin.as", { address: send.from })}</span></td>
        <td>{send.state !== "submitted" ? <span className="ad-status off">{t(`mail.sendState.${send.state}`)}</span> : null}
          {send.delivery.map((entry) => <span key={entry.recipient} className="ml-delivery" data-status={entry.status}>
            <span>{entry.recipient}</span><span className={`ad-status ${entry.status === "bounced" ? "off" : entry.status === "retrying" ? "warn" : "on"}`}>{t(`mail.delivery.${entry.status}`)}</span>
            {entry.reason && <span className="ml-sub">{entry.reason}</span>}
            {entry.attempts !== undefined && entry.status === "retrying" && <span className="ml-sub">{t("mail.admin.attempts", { count: entry.attempts })}</span>}
          </span>)}</td>
      </tr>)}</tbody>
    </table>}
  </>;
}
