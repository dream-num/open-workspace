import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { ActivityList, type ReadTasks } from "./AgentActivity";
import "./connect.css";
import "./agents.css";
import { serviceAccountCapabilities as ops, serviceScopes, type ServiceAccount, type ServiceAccountIssue, type ServiceScope } from "@open-workspace/core/service-account";

/*
 * Security › App access control › Service accounts (K6, decision 0056): the organization's own callers, kept apart
 * from the apps its people gave access to their accounts. An administrator creates one with a name, what it is for
 * and who answers for it, sees what it was given and when it last called, gives it a new credential with an overlap
 * for the old ones, revokes its credentials at once, and disables it. A secret is on the screen once, in the dialog
 * that follows creating or rotating; this page never holds one otherwise, and nothing here stores it.
 */

interface Member { userId: string; name: string; role: string; state: string }
interface Reach { type: string; id: string; role: string }
type Draft = { name: string; purpose: string; responsible: string; scopes: ServiceScope[]; credential: "secret" | "key"; publicKey: string };

const scopeMessage: Record<ServiceScope, string> = { read: "identity.sa.scopeRead", write: "identity.sa.scopeWrite", administer: "identity.sa.scopeAdminister" };

/** What a person pasted as a public key: the JSON Web Key itself, or nothing when it is not JSON. */
function keyOf(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export default function ServiceAccounts() {
  const t = useT();
  const locale = useLocale();
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium", timeStyle: "short" })
    ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
  const [accounts, setAccounts] = useState<ServiceAccount[]>();
  const [members, setMembers] = useState<Member[]>([]);
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState<ServiceAccount | "new">();
  const [rotating, setRotating] = useState<ServiceAccount>();
  const [revoking, setRevoking] = useState<ServiceAccount>();
  const [reaching, setReaching] = useState<ServiceAccount>();
  const [watching, setWatching] = useState<ServiceAccount>();
  const [issued, setIssued] = useState<ServiceAccountIssue>();

  const load = useCallback(() => {
    setFailure("");
    callCapability<{ accounts: ServiceAccount[] }>(ops.list.id, {}).then((answer) => setAccounts(answer.accounts), (error: unknown) => setFailure(errorText(error)));
  }, []);
  useEffect(load, [load]);
  // Whoever answers for an account is one of the organization's active members.
  useEffect(() => {
    callCapability<Member[]>("organization.member.list", {}).then((list) => setMembers(list.filter((member) => member.state === "active" && member.role !== "guest")), () => setMembers([]));
  }, []);

  async function toggle(account: ServiceAccount) {
    setFailure("");
    try {
      await callCapability(ops.update.id, { id: account.id, expectedVersion: account.version, state: account.state === "active" ? "disabled" : "active" });
      load();
    } catch (error) { setFailure(errorText(error)); }
  }
  const scopes = (account: ServiceAccount) => account.scopes.map((scope) => t(scopeMessage[scope])).join(" · ");

  return <section className="ad-section id-accounts" aria-labelledby="id-accounts-title">
    <div className="id-heading">
      <div>
        <h2 id="id-accounts-title">{t("identity.sa.title")}</h2>
        <p className="ad-lead">{t("identity.sa.lead")}</p>
      </div>
      <button type="button" className="ad-button primary" disabled={!accounts} onClick={() => setEditing("new")}>{t("identity.sa.create")}</button>
    </div>
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {!accounts && failure && <button type="button" className="ad-button" onClick={load}>{t("identity.apps.retry")}</button>}
    {!accounts && !failure && <LoadingBar label={t("identity.sa.loading")}/>}
    {accounts && !accounts.length && <p className="ad-message">{t("identity.sa.none")}</p>}
    {accounts && accounts.length > 0 && <div className="id-scroll"><table className="ad-table" aria-label={t("identity.sa.title")}>
      <thead><tr>
        <th>{t("identity.sa.name")}</th><th>{t("identity.sa.responsible")}</th><th>{t("identity.sa.may")}</th><th>{t("identity.sa.credentials")}</th>
        <th>{t("identity.sa.lastCalled")}</th><th>{t("identity.sa.state")}</th><th>{t("identity.sa.actions")}</th>
      </tr></thead>
      <tbody>{accounts.map((account) => <tr key={account.id}>
        <td><strong>{account.name}</strong><br/><span className="id-note">{account.purpose}</span><br/><code className="id-code">{account.id}</code></td>
        <td>{account.responsible.name}<br/>
          <a className="id-link" href={`#/agents/shared/${encodeURIComponent(account.id)}`}>{t("identity.shared.people")}</a></td>
        <td>{scopes(account) || t("identity.sa.noScopes")}
          {account.scopes.includes("administer") && !account.administers && <><br/><span className="id-note">{t("identity.sa.administerClosed")}</span></>}
          <br/><button type="button" className="id-link" onClick={() => setReaching(account)}>{t("identity.sa.reachOf", { name: account.name })}</button></td>
        <td>{account.credentials.length ? <ul className="id-credentials">{account.credentials.map((credential) => <li key={credential.id}>
          {t(credential.kind === "key" ? "identity.sa.key" : "identity.sa.secret")} · {when(credential.createdAt)}
          {credential.expiresAt !== undefined && <><br/><span className="id-note">{t("identity.sa.worksUntil", { date: when(credential.expiresAt) })}</span></>}
        </li>)}</ul> : <span className="id-note">{t("identity.sa.noCredentials")}</span>}</td>
        <td>{account.usedAt === undefined ? t("identity.sa.never") : when(account.usedAt)}</td>
        <td><span className={`ad-status${account.state === "disabled" ? " not_loaded" : ""}`}>{t(account.state === "disabled" ? "identity.sa.disabled" : "identity.sa.active")}</span></td>
        <td><div className="id-actions">
          <button type="button" className="ad-button" aria-label={t("identity.agents.sa.activityOf", { name: account.name })} onClick={() => setWatching(account)}>{t("identity.agents.sa.activity")}</button>
          <button type="button" className="ad-button" aria-label={t("identity.sa.editOf", { name: account.name })} onClick={() => setEditing(account)}>{t("identity.sa.edit")}</button>
          <button type="button" className="ad-button" aria-label={t("identity.sa.rotateOf", { name: account.name })} onClick={() => setRotating(account)}>{t("identity.sa.rotate")}</button>
          <button type="button" className="ad-button" aria-label={t("identity.sa.revokeOf", { name: account.name })} disabled={!account.credentials.length} onClick={() => setRevoking(account)}>{t("identity.sa.revoke")}</button>
          <button type="button" className="ad-button" aria-label={t(account.state === "active" ? "identity.sa.disableOf" : "identity.sa.enableOf", { name: account.name })} onClick={() => void toggle(account)}>
            {t(account.state === "active" ? "identity.sa.disable" : "identity.sa.enable")}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div>}
    {editing && <Details account={editing === "new" ? undefined : editing} members={members} onClose={() => setEditing(undefined)}
      onDone={(issue) => { setEditing(undefined); if (issue) setIssued(issue); load(); }}/>}
    {rotating && <Rotate account={rotating} onClose={() => setRotating(undefined)} onDone={(issue) => { setRotating(undefined); setIssued(issue); load(); }} when={when}/>}
    {revoking && <Revoke account={revoking} onClose={() => setRevoking(undefined)} onDone={() => { setRevoking(undefined); load(); }}/>}
    {reaching && <ReachOf account={reaching} onClose={() => setReaching(undefined)}/>}
    {watching && <ActivityOf account={watching} onClose={() => setWatching(undefined)}/>}
    {issued && <Issued issue={issued} when={when} onClose={() => setIssued(undefined)}/>}
  </section>;
}

/** Creating an account, or changing one: its name, what it is for, who answers for it and what it may do at all. */
function Details({ account, members, onClose, onDone }: { account?: ServiceAccount; members: Member[]; onClose(): void; onDone(issue?: ServiceAccountIssue): void }) {
  const t = useT();
  const id = useId();
  const [draft, setDraft] = useState<Draft>({
    name: account?.name ?? "", purpose: account?.purpose ?? "", responsible: account?.responsible.id ?? "", scopes: account?.scopes ?? ["read", "write"], credential: "secret", publicKey: "",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  const key = draft.credential === "key" ? keyOf(draft.publicKey) : undefined;
  const ready = draft.name.trim() && draft.purpose.trim() && draft.responsible && (account || draft.credential === "secret" || key !== undefined);
  // Someone who answered for it and has left the organization since is still named, so that the form says who it was.
  const choices = account && !members.some((member) => member.userId === account.responsible.id)
    ? [{ userId: account.responsible.id, name: account.responsible.name }, ...members] : members;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailure("");
    try {
      const shared = { name: draft.name.trim(), purpose: draft.purpose.trim(), responsible: draft.responsible, scopes: serviceScopes.filter((scope) => draft.scopes.includes(scope)) };
      if (account) {
        await callCapability(ops.update.id, { id: account.id, expectedVersion: account.version, ...shared });
        onDone();
      } else onDone(await callCapability<ServiceAccountIssue>(ops.create.id, { ...shared, ...(draft.credential === "key" ? { publicKey: key } : {}) }));
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={account ? t("identity.sa.editTitle", { name: account.name }) : t("identity.sa.create")} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="id-form" onSubmit={(event) => void save(event)}>
      <label htmlFor={`${id}-name`}>{t("identity.sa.name")}</label>
      <input id={`${id}-name`} value={draft.name} maxLength={100} autoFocus required onChange={(event) => set({ name: event.target.value })}/>
      <label htmlFor={`${id}-purpose`}>{t("identity.sa.purpose")}</label>
      <textarea id={`${id}-purpose`} value={draft.purpose} maxLength={500} rows={2} required onChange={(event) => set({ purpose: event.target.value })}/>
      <label htmlFor={`${id}-responsible`}>{t("identity.sa.responsible")}</label>
      <SelectControl id={`${id}-responsible`} value={draft.responsible} required onChange={(event) => set({ responsible: event.target.value })}>
        <option value="">{t("identity.sa.chooseResponsible")}</option>
        {choices.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}
      </SelectControl>
      <fieldset>
        <legend>{t("identity.sa.may")}</legend>
        {serviceScopes.map((scope) => <label key={scope} className="id-check">
          <input type="checkbox" checked={draft.scopes.includes(scope)}
            onChange={(event) => set({ scopes: event.target.checked ? [...draft.scopes, scope] : draft.scopes.filter((entry) => entry !== scope) })}/>
          <span>{t(scopeMessage[scope])}{scope === "administer" && <small>{t("identity.sa.administerNote")}</small>}</span>
        </label>)}
      </fieldset>
      {!account && <CredentialChoice id={id} kind={draft.credential} publicKey={draft.publicKey} invalid={draft.credential === "key" && draft.publicKey.trim() !== "" && key === undefined}
        onChange={(credential, publicKey) => set({ credential, publicKey })}/>}
      <p className="id-note">{t("identity.sa.reachNote")}</p>
      {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy || !ready}>{t(account ? "identity.sa.save" : "identity.sa.create")}</button>
      </div>
    </form>
  </Dialog>;
}

/** A secret the workspace makes and shows once, or the public half of a key the program keeps. */
function CredentialChoice({ id, kind, publicKey, invalid, onChange }: { id: string; kind: "secret" | "key"; publicKey: string; invalid: boolean; onChange(kind: "secret" | "key", publicKey: string): void }) {
  const t = useT();
  return <fieldset>
    <legend>{t("identity.sa.credential")}</legend>
    <label className="id-check"><input type="radio" name={`${id}-credential`} checked={kind === "secret"} onChange={() => onChange("secret", publicKey)}/>
      <span>{t("identity.sa.secret")}<small>{t("identity.sa.secretNote")}</small></span></label>
    <label className="id-check"><input type="radio" name={`${id}-credential`} checked={kind === "key"} onChange={() => onChange("key", publicKey)}/>
      <span>{t("identity.sa.key")}<small>{t("identity.sa.keyNote")}</small></span></label>
    {kind === "key" && <>
      <label htmlFor={`${id}-key`}>{t("identity.sa.publicKey")}</label>
      <textarea id={`${id}-key`} className="id-key" value={publicKey} rows={4} spellCheck={false} aria-invalid={invalid} onChange={(event) => onChange("key", event.target.value)}/>
      {invalid && <p className="ad-error" role="alert">{t("identity.sa.publicKeyInvalid")}</p>}
    </>}
  </fieldset>;
}

/** A new credential, and how long the ones before it keep working: the overlap is said before it is given. */
function Rotate({ account, onClose, onDone, when }: { account: ServiceAccount; onClose(): void; onDone(issue: ServiceAccountIssue): void; when(time: number): string }) {
  const t = useT();
  const id = useId();
  const [overlap, setOverlap] = useState("longest");
  const [kind, setKind] = useState<"secret" | "key">(account.credentials[0]?.kind ?? "secret");
  const [publicKey, setPublicKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const key = kind === "key" ? keyOf(publicKey) : undefined;
  async function rotate(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFailure("");
    try {
      onDone(await callCapability<ServiceAccountIssue>(ops.rotate.id, {
        id: account.id, ...(overlap === "longest" ? {} : { overlapSeconds: Number(overlap) }), ...(kind === "key" ? { publicKey: key } : {}),
      }));
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={t("identity.sa.rotateTitle", { name: account.name })} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="id-form" onSubmit={(event) => void rotate(event)}>
      <p>{t("identity.sa.rotateLead")}</p>
      {account.credentials.some((credential) => credential.expiresAt !== undefined) && <p className="id-note">
        {t("identity.sa.rotateAlready", { date: when(Math.max(...account.credentials.map((credential) => credential.expiresAt ?? 0))) })}</p>}
      <label htmlFor={`${id}-overlap`}>{t("identity.sa.overlap")}</label>
      <SelectControl id={`${id}-overlap`} value={overlap} onChange={(event) => setOverlap(event.target.value)}>
        <option value="longest">{t("identity.sa.overlapLongest")}</option>
        <option value="3600">{t("identity.sa.overlapHour")}</option>
        <option value="0">{t("identity.sa.overlapNone")}</option>
      </SelectControl>
      <CredentialChoice id={id} kind={kind} publicKey={publicKey} invalid={kind === "key" && publicKey.trim() !== "" && key === undefined} onChange={(next, text) => { setKind(next); setPublicKey(text); }}/>
      {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy || (kind === "key" && key === undefined)}>{t("identity.sa.rotate")}</button>
      </div>
    </form>
  </Dialog>;
}

/** Revoking ends every credential and every token made with them at once: said before it is done. */
function Revoke({ account, onClose, onDone }: { account: ServiceAccount; onClose(): void; onDone(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function revoke() {
    setBusy(true);
    setFailure("");
    try {
      await callCapability(ops.revoke.id, { id: account.id });
      onDone();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={t("identity.sa.revokeTitle", { name: account.name })} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <p>{t("identity.sa.revokeNotice", { name: account.name })}</p>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    <div className="ad-actions">
      <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => void revoke()}>{t("identity.sa.revoke")}</button>
    </div>
  </Dialog>;
}

/** What the account was given a role on, by name. A file's name is looked up where the administrator may see it. */
/**
 * What a service account did, by task, for the administrators who manage it (AGP-043): the list a person has of their
 * own agents in My agents, read for the account. Nothing is undone from here: an act of the organization's is put
 * right by whoever may do that to the resource.
 */
function ActivityOf({ account, onClose }: { account: ServiceAccount; onClose(): void }) {
  const t = useT();
  const read = useCallback<ReadTasks>((input) => callCapability("identity.serviceaccount.activity.list", { ...input, account: account.id }), [account.id]);
  return <Dialog title={t("identity.agents.sa.activityOf", { name: account.name })} className="id-dialog id-activity" onClose={onClose}>
    <ActivityList read={read} undo={false} empty={t("identity.agents.sa.none")} label={t("identity.agents.sa.activityOf", { name: account.name })}/>
    <div className="ad-actions"><button type="button" className="ad-button" onClick={onClose}>{t("identity.sa.close")}</button></div>
  </Dialog>;
}

function ReachOf({ account, onClose }: { account: ServiceAccount; onClose(): void }) {
  const t = useT();
  const [reach, setReach] = useState<(Reach & { name?: string })[]>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { grants } = await callCapability<{ grants: Reach[] }>("authorization.grant.list", { subject: { kind: "user", id: account.id } });
        const named = await Promise.all(grants.map(async (grant) => {
          if (grant.type !== FILE_RESOURCE_TYPE) return grant;
          const found = await callCapability<{ file: { name: string } }>("drive.admin.file.get", { id: grant.id }).catch(() => undefined);
          return { ...grant, ...(found ? { name: found.file.name } : {}) };
        }));
        if (live) setReach(named);
      } catch (error) { if (live) setFailure(errorText(error)); }
    })();
    return () => { live = false; };
  }, [account.id]);
  const role = (name: string) => t(`identity.sa.role.${["viewer", "commenter", "editor", "manager"].includes(name) ? name : "viewer"}`);
  return <Dialog title={t("identity.sa.reachTitle", { name: account.name })} className="id-dialog" onClose={onClose}>
    <p className="id-note">{t("identity.sa.reachLead")}</p>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {!reach && !failure && <LoadingBar label={t("identity.sa.loading")}/>}
    {reach && !reach.length && <p>{t("identity.sa.reachNone")}</p>}
    {reach && reach.length > 0 && <table className="ad-table" aria-label={t("identity.sa.reachTitle", { name: account.name })}>
      <thead><tr><th>{t("identity.sa.resource")}</th><th>{t("identity.sa.roleGiven")}</th></tr></thead>
      <tbody>{reach.map((grant) => <tr key={`${grant.type}:${grant.id}`}>
        <td>{grant.name ?? <code className="id-code">{grant.id}</code>}<br/><span className="id-note">{grant.type}</span></td><td>{role(grant.role)}</td>
      </tr>)}</tbody>
    </table>}
    <div className="ad-actions"><button type="button" className="ad-button" onClick={onClose}>{t("identity.sa.close")}</button></div>
  </Dialog>;
}

/** The one time a credential is on the screen: the id the program signs in with, where it asks for a token, and the secret. */
function Issued({ issue, when, onClose }: { issue: ServiceAccountIssue; when(time: number): string; onClose(): void }) {
  const t = useT();
  const [copied, setCopied] = useState("");
  const copy = async (what: string, value: string) => {
    await navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopied(what);
  };
  const row = (what: string, label: string, value: string) => <div className="id-copy">
    <span>{label}</span><code>{value}</code>
    <button type="button" className="ad-button" aria-label={t("identity.sa.copyOf", { what: label })} onClick={() => void copy(what, value)}>{t(copied === what ? "identity.sa.copied" : "identity.sa.copy")}</button>
  </div>;
  return <Dialog title={t("identity.sa.issuedTitle", { name: issue.account.name })} className="id-dialog" onClose={onClose}>
    {issue.credential.secret !== undefined
      ? <p role="alert" className="id-once">{t("identity.sa.secretOnce")}</p>
      : <p>{t("identity.sa.keyRegistered")}</p>}
    {row("id", t("identity.sa.clientId"), issue.account.id)}
    {issue.credential.secret !== undefined && row("secret", t("identity.sa.clientSecret"), issue.credential.secret)}
    {row("endpoint", t("identity.sa.tokenEndpoint"), issue.tokenEndpoint)}
    {issue.previousValidUntil !== undefined && <p className="id-note">{t("identity.sa.previousUntil", { date: when(issue.previousValidUntil) })}</p>}
    <p className="id-note">{t("identity.sa.howToSignIn")}</p>
    <div className="ad-actions"><button type="button" className="ad-button primary" onClick={onClose}>{t("identity.sa.done")}</button></div>
  </Dialog>;
}
