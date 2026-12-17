import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import {
  externalMailModes, groupMailSenders, groupReplyModes, type ExternalMailMode, type GroupMailOptions,
  type MailPolicyQuery, type MailPolicyTarget, type MailPolicyView,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./external-mail.css";

const scopes: MailPolicyTarget[] = ["organization", "department", "group", "user", "address"];

export function ExternalMailPolicy() {
  const t = useT();
  const label = (key: string) => t(`mail.routing.${key}`);
  const [query, choose] = useState<MailPolicyQuery>({ scope: "organization" });
  const [view, display] = useState<MailPolicyView>();
  const [targets, setTargets] = useState<NonNullable<MailPolicyView["targets"]>>([]);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<"copied" | "copyFailed">();
  const { scope, id } = query;
  const choices = targets.filter(item => item.scope === scope);
  const request = t("mail.routing.request", {
    scope: label(scope), target: view?.address ?? choices.find(item => item.id === id)?.name ?? label("organization"),
  });
  async function copyRequest() {
    try {
      await navigator.clipboard.writeText(request);
      setCopied("copied");
    } catch {
      setCopied("copyFailed");
    }
  }
  useEffect(() => {
    let current = true;
    display(undefined);
    setCopied(undefined);
    fail("");
    if (scope === "organization" || id) void mailApi.externalRules(query).then(result => {
      if (current) {
        display(result);
        setTargets(result.targets ?? []);
      }
    }, reason => { if (current) fail(errorText(reason)); });
    return () => { current = false; };
  }, [query, id, scope]);

  return <div className="ml-routing">
    <details className="ml-routing-guide">
      <summary>{label("guide")}</summary>
      <p className="ad-hint">{label("guideScope")}</p>
      <p className="ad-hint">{label("guideAgent")}</p>
      {view && <>
        <p className="ml-routing-request">{request}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => void copyRequest()}>{label("copy")}</button>
          {copied && <span className="ad-hint" role="status">{label(copied)}</span>}
        </div>
      </>}
    </details>
    <div className="ml-routing-fields ml-routing-target">
      <label>{label("apply")}
        <SelectControl className="ad-input" value={scope} disabled={busy} onChange={event => {
          const next = event.target.value as MailPolicyTarget;
          choose({ scope: next, id: targets.find(item => item.scope === next)?.id });
        }}>
          {scopes.filter(item => item !== "department" || targets.some(target => target.scope === item))
            .map(item => <option key={item} value={item}>{label(item)}</option>)}
        </SelectControl>
      </label>
      {scope !== "organization" && <label>{label("target")}
        <SelectControl className="ad-input" disabled={busy || !choices.length} value={id ?? ""}
          onChange={event => choose({ scope, id: event.target.value })}>
          {!choices.length && <option value="">{label("empty")}</option>}
          {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </SelectControl>
      </label>}
    </div>
    {scope === "group" && <p className="ad-hint">{label("groupHint")}</p>}
    {error ? <p role="alert" className="ad-error">{error}</p> : view ?
      <RuleEditor key={scope + id} query={query} view={view} saved={display} busy={busy} setBusy={setBusy}/> :
      (scope === "organization" || id) && <p className="ad-hint" role="status">{label("loading")}</p>}
  </div>;
}

function RuleEditor({ query, view, saved, busy, setBusy }: {
  query: MailPolicyQuery; view: MailPolicyView; saved: (view: MailPolicyView) => void;
  busy: boolean; setBusy: (value: boolean) => void;
}) {
  const t = useT();
  const label = (key: string) => t(`mail.routing.${key}`);
  const initial = () => ({
    inbound: view.own.inbound ?? (view.options && view.version === "0" ? "internal" : ""),
    outbound: view.own.outbound === undefined ? "" : view.own.outbound ? "allow" : "deny",
    domains: view.own.domains?.join(", ") ?? "", options: view.options && { ...view.options, active: view.version === "0" || view.options.active },
  });
  const [draft, edit] = useState(initial);
  const [error, fail] = useState("");
  const [notice, notify] = useState(false);
  const { inbound, outbound, domains, options } = draft;
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial()) || Boolean(view.options && view.version === "0");
  function change(patch: Partial<typeof draft>) {
    edit({ ...draft, ...patch });
    fail("");
    notify(false);
  }
  function source(key: keyof MailPolicyView["sources"]) {
    const { names, layer } = view.sources[key];
    return t("mail.routing.from", { source: names.join(", ") || label(layer) });
  }
  async function save() {
    if (busy || !dirty) return;
    setBusy(true);
    fail("");
    notify(false);
    try {
      const next = await mailApi.updateExternalRules({
        ...query, version: view.version, options,
        inbound: (inbound || undefined) as ExternalMailMode | undefined,
        outbound: outbound ? outbound === "allow" : undefined,
        domains: inbound === "domains" ? domains.split(/[,\s]+/).filter(Boolean) : undefined,
      });
      saved(next);
      edit({ ...draft, options: next.options && { ...next.options, active: next.options.active }, domains: next.own.domains?.join(", ") ?? "" });
      notify(true);
    } catch (reason) {
      const code = (reason as { code?: string }).code;
      fail(code === "conflict" ? label("conflict") : code === "forbidden" ? label("denied")
        : code === "invalid_input" && options ? label("addressError") : errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset disabled={busy} className="ml-routing-fields">
      <label>{label("inbound")}
        <SelectControl className="ad-input" value={inbound} onChange={event => change({ inbound: event.target.value })}>
          <option value="">{label("inherit")}</option>
          {externalMailModes.map(mode => <option key={mode} value={mode}>{label(mode)}</option>)}
        </SelectControl>
      </label>
      <label>{label("outbound")}
        <SelectControl className="ad-input" value={outbound} onChange={event => change({ outbound: event.target.value })}>
          <option value="">{label("inherit")}</option>
          <option value="allow">{label("allow")}</option>
          <option value="deny">{label("deny")}</option>
        </SelectControl>
      </label>
      {inbound === "domains" && <label className="ml-routing-full">{label("domainList")}
        <TextField className="ad-input" required value={domains} onChange={event => change({ domains: event.target.value })}/>
      </label>}
      {inbound === "replies" && <p className="ad-hint ml-routing-full">{label("replyHint")}</p>}
      {options && <>
        <label className="ml-routing-full">{label("status")}
          <SelectControl className="ad-input" value={options.active ? "active" : "paused"}
            onChange={event => change({ options: { ...options, active: event.target.value === "active" } })}>
            <option value="active">{label("active")}</option>
            <option value="paused">{label("paused")}</option>
          </SelectControl>
        </label>
        <label>{label("sendAs")}
          <SelectControl className="ad-input" value={options.sendAs}
            onChange={event => change({ options: { ...options, sendAs: event.target.value as GroupMailOptions["sendAs"] } })}>
            {groupMailSenders.map(mode => <option key={mode} value={mode}>{label(mode)}</option>)}
          </SelectControl>
        </label>
        <label>{label("reply")}
          <SelectControl className="ad-input" value={options.reply}
            onChange={event => change({ options: { ...options, reply: event.target.value as GroupMailOptions["reply"] } })}>
            {groupReplyModes.map(mode => <option key={mode} value={mode}>{label(mode === "group" ? "groupReply" : mode)}</option>)}
          </SelectControl>
        </label>
        {options.reply === "custom" && <label className="ml-routing-full">{label("replyAddress")}
          <TextField className="ad-input" type="email" required value={options.replyAddress ?? ""}
            onChange={event => change({ options: { ...options, replyAddress: event.target.value } })}/>
        </label>}
        <p className="ad-hint ml-routing-full">{label(!options.active ? "pauseHint" : view.version === "0" ? "addressHint" : "addressSender")}</p>
      </>}
    </fieldset>
    <section className="ml-routing-result" aria-label={label("effective")}>
      <header><strong>{label("effective")}</strong>{view.address && <span dir="ltr">{view.address}</span>}</header>
      {options && !view.options?.active ? <p>{label("inactive")}</p> : <>
        <div><span>{label("inbound")}</span><b>{label(view.effective.inbound)}</b><small>{source("inbound")}</small></div>
        {view.effective.inbound === "domains" && <div><span>{label("domains")}</span><b>{view.effective.domains.join(", ")}</b><small>{source("domains")}</small></div>}
        {view.options && <div><span>{label("sendAs")}</span><b>{label(view.options.sendAs)}</b><small>{label("address")}</small></div>}
        <div><span>{label("outbound")}</span><b>{label(view.effective.outbound ? "allow" : "deny")}</b><small>{source("outbound")}</small></div>
        {view.identities?.map(item => <div key={item.id}><span>{label("available")}</span><b>{item.address}</b><small>{item.outbound ? item.name : label("internalBadge")}</small></div>)}
      </>}
    </section>
    {error && <p className="ad-error" role="alert">{error}</p>}
    <div className="ad-actions">
      <button className="ad-button primary" type="submit" disabled={!dirty || busy}>{label("save")}</button>
      {dirty && <button type="button" className="ad-button" disabled={busy} onClick={() => change(initial())}>{label("reset")}</button>}
      {notice && <span className="ad-hint" role="status">{label("saved")}</span>}
    </div>
  </form>;
}
