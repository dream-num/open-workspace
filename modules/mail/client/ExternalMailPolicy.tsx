import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import {
  externalMailModes, groupMailSenders, groupReplyModes, mailDomainLimit, validMailDomain, type ExternalMailMode, type GroupMailOptions, type GroupMailReview,
  type MailPolicyQuery, type MailPolicyTarget, type MailPolicyView,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./external-mail.css";

const scopes: MailPolicyTarget[] = ["organization", "address", "department", "group", "user"];

export function MailRuleExamples() {
  const t = useT();
  return <div className="ml-routing-examples">
    <strong>{t("mail.routing.examples")}</strong>
    <dl>
      <dt>{t("mail.routing.partnerTitle")}</dt>
      <dd>{t("mail.routing.partnerHelp")}</dd>
      <dt>{t("mail.routing.teamTitle")}</dt>
      <dd>{t("mail.routing.teamHelp")}</dd>
      <dt>{t("mail.routing.accessTitle")}</dt>
      <dd>{t("mail.routing.accessHelp")}</dd>
    </dl>
  </div>;
}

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
          const sameGroup = (scope === "address" || scope === "group") && targets.find(item => item.scope === next && item.id === id);
          choose({ scope: next, id: (sameGroup || targets.find(item => item.scope === next))?.id });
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
    <p className="ad-hint">{label(scope + "Hint")}</p>
    {error ? <p role="alert" className="ad-error">{error}</p> : view ?
      <RuleEditor key={scope + id} query={query} view={view} saved={display} reload={() => choose({ ...query })} busy={busy} setBusy={setBusy}/> :
      (scope === "organization" || id) && <LoadingBar label={label("loading")}/>}
  </div>;
}

function ruleDraft(view: MailPolicyView) {
  return {
    inbound: view.own.inbound ?? "",
    outbound: view.own.outbound === undefined ? "" : view.own.outbound ? "allow" : "deny",
    domains: view.own.domains?.join(", ") ?? "", options: view.options,
  };
}

function RuleEditor({ query, view, saved, reload, busy, setBusy }: {
  query: MailPolicyQuery; view: MailPolicyView; saved: (view: MailPolicyView) => void;
  reload: () => void; busy: boolean; setBusy: (value: boolean) => void;
}) {
  const t = useT();
  const label = (key: string) => t(`mail.routing.${key}`);
  const [draft, edit] = useState(() => ruleDraft(view));
  const [error, fail] = useState("");
  const [notice, notify] = useState(false);
  const [stale, setStale] = useState(false);
  const { inbound, outbound, domains, options } = draft;
  const list = [...new Set(domains.toLowerCase().split(/[,\s\uFF0C]+/).filter(Boolean))];
  const invalidDomains = inbound === "domains" && (!list.length || list.length > mailDomainLimit || list.some(domain => !validMailDomain(domain)));
  const selfJoin = view.review?.selfJoin && options?.active && options.sendAs === "members";
  const original = ruleDraft(view);
  const changes: { key: string; before: string; after: string }[] = [];
  function compare(key: string, before: string, after: string) {
    if (before !== after) changes.push({ key, before, after });
  }
  compare("inbound", label(original.inbound || "inherit"), label(inbound || "inherit"));
  compare("outbound", label(original.outbound || "inherit"), label(outbound || "inherit"));
  if (inbound === "domains") compare("domains", original.domains || label("inherit"), list.join(", "));
  if (view.options && options) {
    compare("status", label(view.options.active ? "active" : "paused"), label(options.active ? "active" : "paused"));
    compare("sendAs", label(view.options.sendAs), label(options.sendAs));
    compare("reply", replyLabel(view.options), replyLabel(options));
  }
  const dirty = changes.length > 0;
  function replyLabel(value: GroupMailOptions) {
    if (value.reply === "custom") return value.replyAddress || label("custom");
    return label(value.reply === "group" ? "groupReply" : value.reply);
  }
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
    if (busy || !dirty || stale || invalidDomains || selfJoin) return;
    setBusy(true);
    fail("");
    notify(false);
    try {
      const written = await mailApi.updateExternalRules({
        ...query, version: view.version, options, expectedAddress: view.address, expectedReview: view.reviewHash,
        inbound: (inbound || undefined) as ExternalMailMode | undefined,
        outbound: outbound ? outbound === "allow" : undefined,
        domains: inbound === "domains" ? list : inbound === original.inbound ? view.own.domains : undefined,
      });
      // Reload member permissions from the same read used by the administrator's assistant.
      const next = await mailApi.externalRules(query).catch(() => undefined);
      if (!next || next.version !== written.version || next.address !== written.address) {
        setStale(true);
        fail(label(next ? "changedAgain" : "unverified"));
        return;
      }
      saved(next);
      edit(ruleDraft(next));
      notify(true);
    } catch (reason) {
      const code = (reason as { code?: string }).code;
      if (code === "conflict") setStale(true);
      fail(code === "conflict" ? label("conflict") : code === "forbidden" ? label("denied")
        : code === "invalid_input" && options ? label("addressError") : errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset disabled={busy || stale} className="ml-routing-fields">
      {options && <label className="ml-routing-full">{label("status")}
        <SelectControl className="ad-input" value={options.active ? "active" : "paused"}
          onChange={event => {
            const active = event.target.value === "active";
            // Never opt a new list into inherited public delivery by merely switching it on.
            const first = active && view.version === "0" && !inbound;
            change({ options: { ...options, active }, inbound: first ? "internal" : inbound });
          }}>
          <option value="active">{label("active")}</option>
          <option value="paused">{label("paused")}</option>
        </SelectControl>
      </label>}
      {options && !options.active && <p className="ad-hint ml-routing-full">{label("pauseHint")}</p>}
      {options?.active && view.version === "0" && inbound === "internal" && <p className="ad-hint ml-routing-full">{label("activeHint")}</p>}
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
      {inbound === "domains" && <div className="ml-routing-full">
        <TextField className="ad-input" label={label("domainList")} required value={domains} hint={label("domainHint")}
          error={invalidDomains && domains ? t("mail.routing.domainError", { limit: mailDomainLimit }) : undefined}
          onChange={event => change({ domains: event.target.value })}/>
      </div>}
      {inbound === "replies" && <p className="ad-hint ml-routing-full">{label("replyHint")}</p>}
      {(!inbound || !outbound) && <p className="ad-hint ml-routing-full">{label("inheritHint")}</p>}
      {options && <>
        <label>{label("sendAs")}
          <SelectControl className="ad-input" value={options.sendAs}
            onChange={event => change({ options: { ...options, sendAs: event.target.value as GroupMailOptions["sendAs"] } })}>
            {groupMailSenders.map(mode => <option key={mode} value={mode} disabled={mode === "members" && view.review?.selfJoin}>{label(mode)}</option>)}
          </SelectControl>
        </label>
        <label>{label("reply")}
          <SelectControl className="ad-input" value={options.reply}
            onChange={event => change({ options: { ...options, reply: event.target.value as GroupMailOptions["reply"] } })}>
            {groupReplyModes.map(mode => <option key={mode} value={mode}>{label(mode === "group" ? "groupReply" : mode)}</option>)}
          </SelectControl>
        </label>
        <p className="ad-hint">{label("sendHint")}</p>
        <p className="ad-hint">{label(options.reply === "custom" ? "customHint" : options.reply === "group" ? "groupReplyHint" :
          options.reply === "managers" ? "managersHint" : "addressSender")}</p>
        {options.reply === "custom" && <label className="ml-routing-full">{label("replyAddress")}
          <TextField className="ad-input" type="email" required maxLength={254} value={options.replyAddress ?? ""}
            onChange={event => change({ options: { ...options, replyAddress: event.target.value } })}/>
        </label>}
        {view.review?.selfJoin && <p className="ad-hint ml-routing-full">{label("selfJoin")}</p>}
      </>}
    </fieldset>
    <section className="ml-routing-result" aria-label={label("effective")}>
      <header><strong>{label("effective")}</strong>{view.address && <span dir="ltr">{view.address}</span>}</header>
      {view.options && <div><span>{label("status")}</span><b>{label(view.options.active ? "active" : "inactive")}</b><small>{label("address")}</small></div>}
      {(!options || view.options?.active) && <>
        <div><span>{label("inbound")}</span><b>{label(view.effective.inbound)}</b><small>{source("inbound")}</small></div>
        {view.effective.inbound === "domains" && <div><span>{label("domains")}</span><b>{view.effective.domains.join(", ")}</b><small>{source("domains")}</small></div>}
        {view.options && <div><span>{label("sendAs")}</span><b>{label(view.options.sendAs)}</b><small>{label("address")}</small></div>}
        {view.options && <div><span>{label("reply")}</span><b>{replyLabel(view.options)}</b><small>{label("address")}</small></div>}
        <div><span>{label("outbound")}</span><b>{label(view.effective.outbound ? "allow" : "deny")}</b><small>{source("outbound")}</small></div>
        {view.identities?.map(item => <div key={item.id}><span>{label("available")}</span><b>{item.address}</b><small>{item.outbound ? item.name : label("internalBadge")}</small></div>)}
        {view.identities?.length === 0 && <p>{label("noIdentities")}</p>}
      </>}
      {view.review && <MemberReview review={view.review}/>}
      {options && !view.review && <p>{label("reviewUnavailable")}</p>}
    </section>
    {dirty && !stale && <section className="ml-routing-changes" aria-label={label("pending")}>
      <strong>{label("pending")}</strong>
      {changes.map(({ key, before, after }) => <div key={key}>
        <span>{label(key)}</span><span>{before}</span><span aria-hidden="true">→</span><b>{after || label("emptyValue")}</b>
      </div>)}
      {options && !options.active && <p className="ad-hint">{label("pausedSave")}</p>}
    </section>}
    {error && <p className="ad-error" role="alert">{error}</p>}
    <div className="ad-actions">
      <button className="ad-button primary" type="submit" disabled={!dirty || busy || invalidDomains || selfJoin || stale}>{label("save")}</button>
      {stale ? <button type="button" className="ad-button" onClick={reload}>{label("reload")}</button> :
        dirty && <button type="button" className="ad-button" disabled={busy} onClick={() => change(original)}>{label("reset")}</button>}
      {notice && <span className="ad-hint" role="status">{label("saved")}</span>}
    </div>
  </form>;
}

function MemberReview({ review }: { review: GroupMailReview }) {
  const t = useT();
  const label = (key: string) => t(`mail.routing.${key}`);
  return <details className="ml-routing-members">
    <summary>{t("mail.routing.memberCheck", { count: review.total })}</summary>
    <p>{label(review.distributionEnabled ? "distributionOn" : "distributionOff")}</p>
    {review.moderationPolicy !== "none" && <p>{label("moderated")}</p>}
    {review.members.length > 0 && <table>
      <thead><tr><th>{label("memberName")}</th><th>{label("copies")}</th><th>{label("personalOutbound")}</th><th>{label("groupSender")}</th></tr></thead>
      <tbody>{review.members.map((person, index) => <tr key={index}>
        <th scope="row">{person.name}<small>{label(person.role)}</small></th>
        <td>{label(!person.hasMailbox ? "noMailbox" : person.subscribed ? "subscribed" : "noCopies")}</td>
        <td>{label(person.personalOutbound ? "allow" : "deny")}</td>
        <td>{label(person.sendAs === "external" ? "externalSender" : person.sendAs === "internal" ? "internalBadge" : "noIdentity")}</td>
      </tr>)}</tbody>
    </table>}
    {review.members.length < review.total && <p>{t("mail.routing.partial", { shown: review.members.length, total: review.total })}</p>}
  </details>;
}
