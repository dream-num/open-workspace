import { useEffect, useState, type FormEvent } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { Send } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import {
  chatTargetCapabilities as ops, targetAudiences, WEBHOOK_ADDRESS,
  type AdministeredTarget, type SourceAccess, type TargetAudience, type TargetAudienceKind, type TargetSent, type TargetTest,
} from "@open-workspace/core/chat-platform-targets";
import { targetAbilities, targetName, type TargetAbility } from "@open-workspace/core/recipient";

/*
 * Chat targets in Admin › Connections › Chat platforms (BRG-001 to BRG-006): webhooks beside the conversations installed
 * apps reach. An address or a secret is entered once, into a password input, and never shown again: the page knows
 * only whether each is set. "Send test message" says why a send failed in the page's own words (BRG-004).
 */

export interface Webhook { platform: string; name: string; secrets: { id: string; required: boolean }[] }
interface Group { id: string; name: string }
export const targetsHome = "#/admin/p/identity.platforms";

type T = ReturnType<typeof useT>;
const abilityLabels: Record<TargetAbility, string> = {
  post: "identity.platformTarget.can.post", threadReply: "identity.platformTarget.can.threadReply", edit: "identity.platformTarget.can.edit",
  mentions: "identity.platformTarget.can.mentions", ordinaryMessages: "identity.platformTarget.can.ordinaryMessages",
  directMessages: "identity.platformTarget.can.directMessages", files: "identity.platformTarget.can.files",
};
const audienceLabels: Record<TargetAudienceKind, string> = {
  everyone: "identity.platformTarget.audience.everyone", groups: "identity.platformTarget.audience.groups", rules: "identity.platformTarget.audience.rules",
};

/** A text of the page's own for a refusal, by the server's stable code (the server's words are English). */
function refusalText(cause: unknown, fallback: string) {
  if (!(cause instanceof CapabilityRefusal)) return fallback;
  return ({ invalid_input: "identity.platformTarget.error.invalid", conflict: "identity.platformTarget.error.conflict", unsupported: "identity.platformTarget.error.unsupported",
    unavailable: "identity.platformTarget.error.unavailable", not_found: "identity.platformTarget.error.missing" } as Record<string, string>)[cause.code] ?? fallback;
}

function when(t: T, locale: string, at: number) {
  const options = { dateStyle: "medium", timeStyle: "short" } as const;
  return displayFormats()?.dateTime(at, options) ?? new Intl.DateTimeFormat(locale, options).format(at);
}

/** The last test, in words: sent at a time, or why not (BRG-004). */
function TestLine({ tested }: { tested?: TargetTest }) {
  const t = useT();
  const locale = useLocale();
  if (!tested) return <span>{t("identity.platformTarget.notTested")}</span>;
  const time = when(t, locale, tested.at);
  return tested.sent ? <span>{t("identity.platformTarget.sentAt", { time })}</span>
    : <span className="ad-error">{t("identity.platformTarget.failedAt", { time, reason: t(`identity.platformTarget.why.${tested.why ?? "unknown"}`) })}</span>;
}

function audienceText(t: T, audience: TargetAudience, groups: Group[]) {
  if (audience.who === "everyone" || !audience.groups?.length) return t(audienceLabels[audience.who]);
  const names = audience.groups.map(id => groups.find(group => group.id === id)?.name ?? id);
  return t(audience.who === "groups" ? "identity.platformTarget.audience.groupsNamed" : "identity.platformTarget.audience.rulesNamed", { groups: names.join(", ") });
}

function useGroups() {
  const [groups, setGroups] = useState<Group[]>([]);
  useEffect(() => {
    let current = true;
    // Without the organization module there are no groups to choose, and a target is for everyone or for rules.
    callCapability<Group[]>("organization.group.list").then(found => { if (current) setGroups(found); }, () => {});
    return () => { current = false; };
  }, []);
  return groups;
}

/** The list on the Chat platforms page: every target, what it can do, who may send to it and its last test. */
export function TargetsSection({ targets, installations }: { targets: AdministeredTarget[]; installations: ChatInstallation[] }) {
  const t = useT();
  const groups = useGroups();
  return <section className="ad-section" aria-labelledby="id-targets-title">
    <div className="id-heading"><h2 id="id-targets-title">{t("identity.platformTarget.title")}</h2>
      <div className="id-target-actions">
        <a className="ad-button primary" href={`${targetsHome}/targets/new/webhook`}>{t("identity.platformTarget.addWebhook")}</a>
        {installations.length > 0 && <a className="ad-button" href={`${targetsHome}/targets/new/app`}>{t("identity.platformTarget.addConversation")}</a>}
      </div></div>
    <p className="ad-lead">{t("identity.platformTarget.lead")}</p>
    {!targets.length ? <p>{t("identity.platformTarget.empty")}</p> : <div className="id-scroll"><table className="ad-table" aria-label={t("identity.platformTarget.title")}>
      <thead><tr><th>{t("identity.platformTarget.name")}</th><th>{t("identity.platformTarget.connection")}</th><th>{t("identity.platformTarget.whoMay")}</th><th>{t("identity.platformTarget.lastTest")}</th></tr></thead>
      <tbody>{targets.map(target => <tr key={target.id}>
        <td><a href={`${targetsHome}/targets/${encodeURIComponent(target.id)}`}>{targetName(target.display)}</a></td>
        <td>{t(target.connection === "webhook" ? "identity.platformTarget.webhookSendsOnly" : "identity.platformTarget.app")}</td>
        <td>{audienceText(t, target.audience, groups)}</td>
        <td><TestLine tested={target.tested}/></td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}

function AudienceFields({ value, onChange, groups }: { value: TargetAudience; onChange: (value: TargetAudience) => void; groups: Group[] }) {
  const t = useT();
  return <fieldset className="id-audience"><legend>{t("identity.platformTarget.whoMay")}</legend>
    {targetAudiences.filter(who => who !== "groups" || groups.length > 0).map(who => <label key={who} className="id-choice">
      <input type="radio" name="audience" value={who} checked={value.who === who} onChange={() => onChange(who === "everyone" ? { who } : { who, groups: [] })}/>
      {t(audienceLabels[who])}</label>)}
    {/* For rules, the groups say who may make a rule to it; with none chosen, every member who manages a space may. */}
    {value.who !== "everyone" && groups.length > 0 && <div className="id-groups" role="group"
      aria-label={t(value.who === "groups" ? "identity.platformTarget.audience.groups" : "identity.platformTarget.audience.ruleGroups")}>
      {value.who === "rules" && <p className="ad-hint">{t("identity.platformTarget.audience.ruleGroups")}</p>}
      {groups.map(group => <label key={group.id} className="id-choice">
      <input type="checkbox" checked={value.groups?.includes(group.id) ?? false} onChange={event => {
        const chosen = event.currentTarget.checked ? [...value.groups ?? [], group.id] : (value.groups ?? []).filter(id => id !== group.id);
        onChange(value.who === "rules" && !chosen.length ? { who: "rules" } : { who: value.who, groups: chosen });
      }}/>{group.name}</label>)}</div>}
    <small>{t("identity.platformTarget.guestsNever")}</small>
  </fieldset>;
}

const webhookName = (t: T, webhook: Webhook) => {
  const text = t(`identity.platformName.${webhook.platform}`);
  return text === `identity.platformName.${webhook.platform}` ? webhook.name : text;
};
const secretLabel = (t: T, id: string) => {
  const text = t(`identity.platformTarget.secret.${id}`);
  return text === `identity.platformTarget.secret.${id}` ? id : text;
};

/** Adding a webhook: its platform, its address and secrets, the conversation's name and who may send to it. */
export function NewWebhook({ webhooks, onCreated }: { webhooks: Webhook[]; onCreated: (target: AdministeredTarget) => void }) {
  const t = useT();
  const groups = useGroups();
  const [platform, setPlatform] = useState(webhooks[0]?.platform ?? "");
  const [audience, setAudience] = useState<TargetAudience>({ who: "everyone" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const webhook = webhooks.find(entry => entry.platform === platform);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const text = (name: string) => String(fields.get(name) ?? "").trim();
    const secrets = Object.fromEntries((webhook?.secrets ?? []).map(field => [field.id, text("secret." + field.id)]).filter(([, value]) => value));
    setBusy(true);
    setError("");
    try {
      const made = await callCapability<AdministeredTarget>(ops.create.id, { platform, connection: "webhook", address: text("address"), conversation: text("conversation"),
        ...(text("workspace") ? { workspace: text("workspace") } : {}), ...(Object.keys(secrets).length ? { secrets } : {}), audience });
      form.reset();
      onCreated(made);
    } catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.create")); }
    finally { setBusy(false); }
  }
  return <><h1>{t("identity.platformTarget.addWebhook")}</h1>
    <form className="ad-card id-form" onSubmit={submit}>
      <p>{t("identity.platformTarget.webhookLead")}</p>
      <label htmlFor="target-platform">{t("identity.platformSetup.platform")}</label>
      <SelectControl id="target-platform" value={platform} onChange={event => setPlatform(event.currentTarget.value)} disabled={busy}>
        {webhooks.map(entry => <option key={entry.platform} value={entry.platform}>{webhookName(t, entry)}</option>)}
      </SelectControl>
      <label htmlFor="target-address">{t("identity.platformTarget.address")}</label>
      <input id="target-address" name="address" type="password" autoComplete="off" required aria-describedby="target-address-note" disabled={busy}/>
      <small id="target-address-note">{t("identity.platformTarget.addressNote")}</small>
      {webhook?.secrets.map(field => <div key={field.id} className="id-field">
        <label htmlFor={"target-secret-" + field.id}>{t(field.required ? "identity.platformTarget.secretRequired" : "identity.platformTarget.secretOptional", { name: secretLabel(t, field.id) })}</label>
        <input id={"target-secret-" + field.id} name={"secret." + field.id} type="password" autoComplete="off" required={field.required} disabled={busy}/>
      </div>)}
      <label htmlFor="target-conversation">{t("identity.platformTarget.conversationName")}</label>
      <input id="target-conversation" name="conversation" required maxLength={80} disabled={busy}/>
      <label htmlFor="target-workspace">{t("identity.platformTarget.workspaceName")}</label>
      <input id="target-workspace" name="workspace" maxLength={80} disabled={busy}/>
      <AudienceFields value={audience} onChange={setAudience} groups={groups}/>
      {error && <p className="ad-error" role="alert">{t(error)}</p>}
      <div><button className="ad-button primary" disabled={busy || !webhook}>{t("identity.platformTarget.add")}</button></div>
    </form></>;
}

/** Adding a conversation an installed app reaches: from a pasted link, or found by name where the app may list them (BRG-002). */
export function NewAppTarget({ installations, onCreated }: { installations: ChatInstallation[]; onCreated: (target: AdministeredTarget) => void }) {
  const t = useT();
  const groups = useGroups();
  const [installation, setInstallation] = useState(installations[0]?.id ?? "");
  const [audience, setAudience] = useState<TargetAudience>({ who: "everyone" });
  const [found, setFound] = useState<{ id: string; name: string }[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const chosen = installations.find(entry => entry.id === installation);
  async function create(input: object, workspace: string) {
    setBusy(true);
    setError("");
    try {
      onCreated(await callCapability<AdministeredTarget>(ops.create.id, { platform: chosen?.platform, connection: "app", installation, ...input,
        ...(workspace ? { workspace } : {}), audience }));
    } catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.create")); }
    finally { setBusy(false); }
  }
  const workspaceOf = (form: HTMLFormElement | null) => String(new FormData(form ?? undefined).get("workspace") ?? "").trim();
  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get("query") ?? "").trim();
    setBusy(true);
    setError("");
    try { setFound((await callCapability<{ conversations: { id: string; name: string }[] }>(ops.conversations.id, { installation, query })).conversations); }
    catch (cause) { setFound(undefined); setError(refusalText(cause, "identity.platformTarget.error.search")); }
    finally { setBusy(false); }
  }
  return <><h1>{t("identity.platformTarget.addConversation")}</h1>
    <form className="ad-card id-form" id="target-app" onSubmit={event => {
      event.preventDefault();
      const link = String(new FormData(event.currentTarget).get("link") ?? "").trim();
      void create({ link }, workspaceOf(event.currentTarget));
    }}>
      <label htmlFor="target-installation">{t("identity.platformTarget.installation")}</label>
      <SelectControl id="target-installation" value={installation} onChange={event => { setInstallation(event.currentTarget.value); setFound(undefined); }} disabled={busy}>
        {installations.map(entry => <option key={entry.id} value={entry.id}>{`${entry.installation ?? entry.appName} · ${entry.platform}`}</option>)}
      </SelectControl>
      <label htmlFor="target-workspace-app">{t("identity.platformTarget.workspaceName")}</label>
      <input id="target-workspace-app" name="workspace" maxLength={80} disabled={busy}/>
      <AudienceFields value={audience} onChange={setAudience} groups={groups}/>
      <h2>{t("identity.platformTarget.byLink")}</h2>
      <label htmlFor="target-link">{t("identity.platformTarget.link")}</label>
      <input id="target-link" name="link" type="url" required disabled={busy} aria-describedby="target-link-note"/>
      <small id="target-link-note">{t("identity.platformTarget.linkNote")}</small>
      <div><button className="ad-button primary" disabled={busy || !chosen}>{t("identity.platformTarget.add")}</button></div>
    </form>
    <form className="ad-card id-form" onSubmit={search} role="search" aria-label={t("identity.platformTarget.byName")}>
      <h2>{t("identity.platformTarget.byName")}</h2>
      <label htmlFor="target-query">{t("identity.platformTarget.query")}</label>
      <input id="target-query" name="query" maxLength={80} disabled={busy}/>
      <div><button className="ad-button" disabled={busy || !chosen}>{t("identity.platformTarget.search")}</button></div>
      {found && (!found.length ? <p role="status">{t("identity.platformTarget.noneFound")}</p> :
        <ul className="id-found" aria-label={t("identity.platformTarget.found")}>{found.map(item => <li key={item.id}><span>{item.name}</span>
          <button type="button" className="ad-button" disabled={busy} aria-label={t("identity.platformTarget.addNamed", { name: item.name })}
            onClick={() => void create({ conversationId: item.id }, workspaceOf(document.getElementById("target-app") as HTMLFormElement | null))}>{t("identity.platformTarget.add")}</button></li>)}</ul>)}
    </form>
    {error && <p className="ad-error" role="alert">{t(error)}</p>}</>;
}

/** One target: what it can do, its test, its names, its address or secrets, who may send to it, and removing it. */
export function TargetDetail({ target, webhooks, onChange, onRemove }: {
  target: AdministeredTarget; webhooks: Webhook[]; onChange: (target: AdministeredTarget) => void; onRemove: () => void;
}) {
  const t = useT();
  const groups = useGroups();
  const [audience, setAudience] = useState(target.audience);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TargetSent>();
  const [source, setSource] = useState<SourceAccess>();
  async function checkSource() {
    setBusy(true); setError(""); setSource(undefined);
    try { setSource(await callCapability(ops.sourceCheck.id, { id: target.id })); }
    catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.test")); }
    finally { setBusy(false); }
  }
  const [removing, setRemoving] = useState(false);
  const name = targetName(target.display);
  const scopeNote = target.sourceScopes && `identity.platformTarget.scopeNote.${target.platform}`;
  const webhook = webhooks.find(entry => entry.platform === target.platform);
  async function change(input: object) {
    setBusy(true);
    setError("");
    try { onChange(await callCapability<AdministeredTarget>(ops.update.id, { id: target.id, ...input })); }
    catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.update")); }
    finally { setBusy(false); }
  }
  async function write(action?: "begin" | "check" | "disable") {
    setBusy(true); setError("");
    try {
      if (action) await callCapability(ops.pairedWrite.id, { id: target.id, action });
      onChange(await callCapability<AdministeredTarget>(ops.get.id, { id: target.id }));
    } catch { setError("identity.platformTarget.writeError"); }
    finally { setBusy(false); }
  }
  async function test() {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      setResult(await callCapability<TargetSent>(ops.test.id, { id: target.id }));
      onChange(await callCapability<AdministeredTarget>(ops.get.id, { id: target.id }));
    } catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.test")); }
    finally { setBusy(false); }
  }
  function saveNames(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void change({ conversation: String(fields.get("conversation") ?? "").trim(), workspace: String(fields.get("workspace") ?? "").trim() });
  }
  function saveSecrets(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const entered = [...new FormData(form)].map(([key, value]) => [key, String(value).trim()] as const).filter(([, value]) => value);
    if (!entered.length) { setError("identity.platformSetup.enterValue"); return; }
    const address = entered.find(([key]) => key === WEBHOOK_ADDRESS)?.[1];
    const secrets = Object.fromEntries(entered.filter(([key]) => key !== WEBHOOK_ADDRESS));
    form.reset();
    void change({ ...(address ? { address } : {}), ...(Object.keys(secrets).length ? { secrets } : {}) });
  }
  async function remove() {
    setBusy(true);
    setError("");
    try { await callCapability(ops.remove.id, { id: target.id }); onRemove(); }
    catch (cause) { setError(refusalText(cause, "identity.platformTarget.error.remove")); }
    finally { setBusy(false); }
  }
  return <>
    <h1>{name}</h1>
    {target.writeStatus && <section className="ad-card"><h2>{t("identity.platformTarget.writeTitle")}</h2>
      <p role="status">{t(`identity.platformTarget.write.${target.writeStatus.state}`, { platform: target.display.platform })}</p>
      {target.writeStatus.challenge && <p><code>{target.writeStatus.challenge}</code></p>}
      {["off", "expired"].includes(target.writeStatus.state) ? <button className="ad-button" disabled={busy} onClick={() => void write("begin")}>{t("identity.platformTarget.writeBegin")}</button> :
        <div className="id-actions">{target.writeStatus.state !== "ready" && <button key={target.writeStatus.state} className="ad-button" disabled={busy}
          onClick={() => void write(target.writeStatus?.state === "waiting" ? undefined : "check")}>{t(target.writeStatus.state === "waiting" ?
            "identity.platformTarget.writeUpdate" : target.writeStatus.state === "checking" ? "identity.platformTarget.writeRefresh" : "identity.platformTarget.writeCheck")}</button>}
          <button className="ad-button" disabled={busy} onClick={() => void write("disable")}>{t("identity.platformTarget.writeDisable")}</button></div>}</section>}
    {target.sourceScopes && <section className="ad-card"><div className="id-heading"><h2>{t("identity.platformTarget.sourceTitle")}</h2>
      <button className="ad-button" disabled={busy} onClick={() => void checkSource()}>{t("identity.platformTarget.sourceCheck")}</button></div>
      <p>{t("identity.platformTarget.sourceScopes")}</p><ul>{target.sourceScopes.map(scope => <li key={scope}><code>{scope}</code></li>)}</ul>
      {scopeNote && t(scopeNote) !== scopeNote && <p>{t(scopeNote)}</p>}
      {source && <p role="status">{source.ready ? t("identity.platformTarget.sourceReady") :
        t(source.why === "not_allowed" || source.why === "unknown" ? `identity.platformTarget.sourceWhy.${source.why}` : `identity.platformTarget.why.${source.why}`)}</p>}
    </section>}
    {target.can.post && !target.writeStatus && <section className="ad-card"><div className="id-heading"><h2>{t("identity.platformTarget.test")}</h2>
      <button className="ad-button primary" onClick={() => void test()} disabled={busy}><Send size={16}/>{t("identity.platformTarget.sendTest")}</button></div>
      <p>{t("identity.platformTarget.testNote")}</p>
      <div role="status" className="id-test-result">{result ? (result.sent ? t("identity.platformTarget.sent") : <span className="ad-error">
        {t("identity.platformTarget.notSent", { reason: t(`identity.platformTarget.why.${result.why}`) })}</span>) : <TestLine tested={target.tested}/>}</div>
    </section>}
    <section className="ad-card"><h2>{t("identity.platformTarget.canTitle")}</h2>
      <p>{t(target.connection === "webhook" ? "identity.platformTarget.webhookCan" : "identity.platformTarget.appCan")}</p>
      <dl className="id-abilities" aria-label={t("identity.platformTarget.canTitle")}>{targetAbilities.map(ability => <div key={ability}>
        {ability === "ordinaryMessages" && target.sourceScopes ? <><dt>{t("identity.platformTarget.privateText")}</dt><dd>{t("identity.platformTarget.requiresPairing")}</dd></> :
          <><dt>{t(abilityLabels[ability])}</dt><dd>{t(target.can[ability] ? "identity.platformSetup.supported" : "identity.platformSetup.unsupported")}</dd></>}
      </div>)}</dl>
    </section>
    <form className="ad-card id-form" onSubmit={saveNames} key={`names-${target.updatedAt}`}><h2>{t("identity.platformTarget.names")}</h2>
      <label htmlFor="detail-conversation">{t("identity.platformTarget.conversationName")}</label>
      <input id="detail-conversation" name="conversation" defaultValue={target.display.conversation} required maxLength={80} disabled={busy}/>
      <label htmlFor="detail-workspace">{t("identity.platformTarget.workspaceName")}</label>
      <input id="detail-workspace" name="workspace" defaultValue={target.display.workspace ?? ""} maxLength={80} disabled={busy}/>
      <div><button className="ad-button primary" disabled={busy}>{t("identity.platformTarget.saveNames")}</button></div>
    </form>
    {target.connection === "webhook" && <form className="ad-card id-form" onSubmit={saveSecrets}><h2>{t("identity.platformTarget.addressTitle")}</h2>
      {(target.secrets ?? []).map(field => {
        const label = field.id === WEBHOOK_ADDRESS ? t("identity.platformTarget.address") : secretLabel(t, field.id);
        return <fieldset key={field.id}>
          <label htmlFor={"detail-" + field.id}>{label}</label>
          <small id={`detail-${field.id}-state`}>{t(field.set ? "identity.platformTarget.setHidden" : "identity.platformSetup.notSet")}</small>
          <input id={"detail-" + field.id} name={field.id} type="password" autoComplete="off" aria-describedby={`detail-${field.id}-state`} disabled={busy || !webhook}/>
        </fieldset>;
      })}
      <div><button className="ad-button primary" disabled={busy || !webhook}>{t("identity.platformTarget.replace")}</button></div>
    </form>}
    <section className="ad-card id-form"><h2>{t("identity.platformTarget.whoMay")}</h2>
      <AudienceFields value={audience} onChange={setAudience} groups={groups}/>
      <div><button className="ad-button primary" disabled={busy} onClick={() => void change({ audience })}>{t("identity.platformTarget.saveAudience")}</button></div>
    </section>
    <div className="id-actions"><button className="ad-button" disabled={busy} onClick={() => { setError(""); setRemoving(true); }}>{t("identity.platformSetup.remove")}</button></div>
    {error && !removing && <p role="alert" className="ad-error">{t(error)}</p>}
    {removing && <Dialog title={t("identity.platformSetup.removeNamed", { name })} className="id-dialog" onClose={() => { if (!busy) setRemoving(false); }}>
      <p>{t("identity.platformTarget.removeNote")}</p>{error && <p role="alert" className="ad-error">{t(error)}</p>}
      <div className="ad-actions"><button className="ad-button" disabled={busy} onClick={() => setRemoving(false)}>{t("identity.platformSetup.cancel")}</button>
        <button className="ad-button primary" disabled={busy} onClick={() => void remove()}>{t("identity.platformSetup.remove")}</button></div>
    </Dialog>}
  </>;
}
