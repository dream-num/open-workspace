import { useCallback, useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import type {
  MailAccessPolicy, MailAlias, MailGatewayConfig, MailOrgRule, MailOverview, MailRuleActionType, MailRuleDirection, MailSecurityPolicy, MailSpamAction,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import { detectMailBrand, mailBrandLabelKey } from "./provider-brands";
import { MailProviderMark } from "./ProviderMark";

/** Admin › Apps › Mail: Mailbox aliases (BP22). */
export function AliasesAdmin({ overview }: { overview: MailOverview }) {
  const t = useT();
  const [aliases, setAliases] = useState<MailAlias[]>();
  const [alias, setAlias] = useState("");
  const [mailbox, setMailbox] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(() => {
    setError("");
    void mailApi.aliases().then(setAliases, failure => setError(errorText(failure)));
  }, []);
  useEffect(load, [load]);

  const mailboxes = [...new Set([
    ...(overview.bindings ?? []).map(row => row.address),
    ...overview.testMailboxes.map(row => row.address),
  ])];

  async function add() {
    if (!alias.trim() || !mailbox.trim() || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await mailApi.addAlias(alias.trim(), mailbox.trim());
      setAlias("");
      setNotice(t("mail.admin.aliases.added"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function remove(address: string) {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await mailApi.removeAlias(address);
      setNotice(t("mail.admin.aliases.removed"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const domain = overview.domains[0];
  return <>
    {aliases && aliases.length > 0 ? <table className="ad-table" aria-label={t("mail.admin.aliases.title")}>
      <thead><tr><th>{t("mail.admin.aliases.alias")}</th><th>{t("mail.admin.aliases.target")}</th><th/></tr></thead>
      <tbody>{aliases.map(row => <tr key={row.alias}>
        <td>{row.alias}</td><td>{row.mailbox}</td>
        <td><button type="button" className="ad-link" disabled={busy} onClick={() => void remove(row.alias)}>{t("mail.admin.aliases.remove")}</button></td>
      </tr>)}</tbody>
    </table> : <div className="ad-value">{t("mail.admin.none")}</div>}
    <form className="ad-filters ad-audit-filters" onSubmit={event => { event.preventDefault(); void add(); }}>
      <label className="ad-field">{t("mail.admin.aliases.alias")}
        <input className="ad-input" type="email" required value={alias} placeholder={domain ? `sales@${domain}` : undefined} onChange={event => setAlias(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.aliases.target")}
        <input className="ad-input" type="email" required value={mailbox} list="mail-alias-targets" onChange={event => setMailbox(event.target.value)}/></label>
      <datalist id="mail-alias-targets">{mailboxes.map(item => <option key={item} value={item}/>)}</datalist>
      <button type="submit" className="ad-button" disabled={busy || !alias.trim() || !mailbox.trim()}>{t("mail.admin.aliases.add")}</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/** Admin › Apps › Mail: External POP and IMAP client access controls (BP22). */
export function AccessPolicyAdmin() {
  const t = useT();
  const [policy, setPolicy] = useState<MailAccessPolicy>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(() => {
    setError("");
    void mailApi.accessPolicy().then(setPolicy, failure => setError(errorText(failure)));
  }, []);
  useEffect(load, [load]);

  async function toggle(patch: { imapEnabled?: boolean; popEnabled?: boolean }) {
    if (busy || !policy) return;
    const previous = policy;
    setPolicy({ ...policy, ...patch });
    setBusy(true); setError(""); setNotice("");
    try {
      const updated = await mailApi.setAccessPolicy(patch);
      setPolicy(updated);
      setNotice(t("mail.admin.saved"));
    } catch (failure) {
      setPolicy(previous);
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  if (!policy) return error ? <p className="ad-error" role="alert">{error}</p> : <LoadingBar label={t("mail.admin.loading")}/>;
  return <>
    <div className="ad-filters">
      <label className="ad-field">
        <input type="checkbox" checked={policy.imapEnabled} disabled={busy} onChange={event => void toggle({ imapEnabled: event.target.checked })}/>
        {" "}{t("mail.admin.access.allowImap")}
      </label>
      <label className="ad-field">
        <input type="checkbox" checked={policy.popEnabled} disabled={busy} onChange={event => void toggle({ popEnabled: event.target.checked })}/>
        {" "}{t("mail.admin.access.allowPop")}
      </label>
    </div>
    <p className="ad-hint">{t("mail.admin.access.ports", { imapPort: policy.imap.port, popPort: policy.pop.port, smtpPort: policy.smtp.port })}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/** Admin › Apps › Mail: Spam filter, malware blocking, attachment limits, and mandatory legal signature (BP22). */
export function SecurityPolicyAdmin() {
  const t = useT();
  const [policy, setPolicy] = useState<MailSecurityPolicy>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    void mailApi.securityPolicy().then(setPolicy, failure => setError(errorText(failure)));
  }, []);

  async function save() {
    if (!policy || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const saved = await mailApi.setSecurityPolicy(policy);
      setPolicy(saved);
      setNotice(t("mail.admin.saved"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  if (!policy) return error ? <p className="ad-error" role="alert">{error}</p> : <LoadingBar label={t("mail.admin.loading")}/>;
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  return <form className="ad-edit" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="ad-filters">
      <label className="ad-field">
        <input type="checkbox" checked={policy.spamFilterEnabled} disabled={busy} onChange={event => setPolicy({ ...policy, spamFilterEnabled: event.target.checked })}/>
        {" "}{t("mail.admin.security.spamFilter")}
      </label>
      <label className="ad-field">
        <input type="checkbox" checked={policy.virusScanEnabled} disabled={busy} onChange={event => setPolicy({ ...policy, virusScanEnabled: event.target.checked })}/>
        {" "}{t("mail.admin.security.virusScan")}
      </label>
      <label className="ad-field">
        <input type="checkbox" checked={policy.blockExecutableAttachments} disabled={busy} onChange={event => setPolicy({ ...policy, blockExecutableAttachments: event.target.checked })}/>
        {" "}{t("mail.admin.security.blockExecutables")}
      </label>
    </div>
    <div className="ad-filters ad-audit-filters">
      <label className="ad-field">{t("mail.admin.security.spamThreshold")}
        <input className="ad-input" type="number" min={1} max={20} value={policy.spamThreshold} disabled={busy}
          onChange={event => setPolicy({ ...policy, spamThreshold: Math.max(1, Math.min(20, Number(event.target.value) || 5)) })}/></label>
      <label className="ad-field">{t("mail.admin.security.spamAction")}
        <SelectControl className="ad-input" value={policy.spamAction} disabled={busy}
          onChange={event => setPolicy({ ...policy, spamAction: event.target.value as MailSpamAction })}>
          <option value="spam">{t("mail.admin.security.action.spam")}</option>
          <option value="quarantine">{t("mail.admin.security.action.quarantine")}</option>
          <option value="reject">{t("mail.admin.security.action.reject")}</option>
        </SelectControl></label>
      <label className="ad-field">{t("mail.admin.security.maxOutboundMb")}
        <input className="ad-input" type="number" min={1} max={50} value={mb(policy.maxOutboundAttachmentBytes)} disabled={busy}
          onChange={event => setPolicy({ ...policy, maxOutboundAttachmentBytes: Math.max(1, Math.min(50, Number(event.target.value) || 25)) * 1024 * 1024 })}/></label>
      <label className="ad-field">{t("mail.admin.security.maxInboundMb")}
        <input className="ad-input" type="number" min={1} max={100} value={mb(policy.maxInboundAttachmentBytes)} disabled={busy}
          onChange={event => setPolicy({ ...policy, maxInboundAttachmentBytes: Math.max(1, Math.min(100, Number(event.target.value) || 50)) * 1024 * 1024 })}/></label>
    </div>
    <label className="ad-field">{t("mail.admin.security.legalSignature")}
      <textarea className="ad-input" rows={3} maxLength={4000} value={policy.legalSignature} disabled={busy}
        placeholder={t("mail.admin.security.legalPlaceholder")}
        onChange={event => setPolicy({ ...policy, legalSignature: event.target.value })}/></label>
    <p className="ad-hint">{t("mail.admin.security.legalHint")}</p>
    <div className="ad-actions">
      <button type="submit" className="ad-button" disabled={busy}>{t("mail.admin.security.save")}</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </form>;
}

/** Admin › Apps › Mail: Organization mail filtering rules (BP22). */
export function OrgRulesAdmin() {
  const t = useT();
  const [rules, setRules] = useState<MailOrgRule[]>();
  const [name, setName] = useState("");
  const [direction, setDirection] = useState<MailRuleDirection>("both");
  const [senderDomain, setSenderDomain] = useState("");
  const [subjectContains, setSubjectContains] = useState("");
  const [attachmentNameContains, setAttachmentNameContains] = useState("");
  const [actionType, setActionType] = useState<MailRuleActionType>("quarantine");
  const [actionValue, setActionValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(() => {
    setError("");
    void mailApi.orgRules().then(setRules, failure => setError(errorText(failure)));
  }, []);
  useEffect(load, [load]);

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const conditions = {
        ...(senderDomain.trim() ? { senderDomain: senderDomain.trim() } : {}),
        ...(subjectContains.trim() ? { subjectContains: subjectContains.trim() } : {}),
        ...(attachmentNameContains.trim() ? { attachmentNameContains: attachmentNameContains.trim() } : {}),
      };
      const action = {
        type: actionType,
        ...(actionType === "reject" && actionValue.trim() ? { reason: actionValue.trim() } : {}),
        ...(actionType === "route" && actionValue.trim() ? { routeTo: actionValue.trim() } : {}),
        ...(actionType === "tag" && actionValue.trim() ? { tag: actionValue.trim() } : {}),
      };
      await mailApi.createOrgRule({ name: name.trim(), direction, conditions, action });
      setName(""); setSenderDomain(""); setSubjectContains(""); setAttachmentNameContains(""); setActionValue("");
      setNotice(t("mail.admin.rules.created"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(rule: MailOrgRule) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await mailApi.updateOrgRule({ id: rule.id, enabled: !rule.enabled });
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await mailApi.deleteOrgRule(id);
      setNotice(t("mail.admin.rules.deleted"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const summarize = (rule: MailOrgRule) => {
    const parts: string[] = [];
    if (rule.conditions.sender) parts.push(`from:${rule.conditions.sender}`);
    if (rule.conditions.senderDomain) parts.push(`domain:${rule.conditions.senderDomain}`);
    if (rule.conditions.subjectContains) parts.push(`subject:${rule.conditions.subjectContains}`);
    if (rule.conditions.attachmentNameContains) parts.push(`file:${rule.conditions.attachmentNameContains}`);
    if (rule.conditions.headerName) parts.push(`header:${rule.conditions.headerName}`);
    return parts.join(", ");
  };

  return <>
    {rules && rules.length > 0 ? <table className="ad-table" aria-label={t("mail.admin.rules.title")}>
      <thead><tr><th>{t("mail.admin.rules.name")}</th><th>{t("mail.admin.rules.direction")}</th><th>{t("mail.admin.rules.match")}</th><th>{t("mail.admin.rules.action")}</th><th>{t("mail.admin.state")}</th><th/></tr></thead>
      <tbody>{rules.map(rule => <tr key={rule.id}>
        <td>{rule.name}</td>
        <td>{t(`mail.admin.rules.dir.${rule.direction}`)}</td>
        <td>{summarize(rule)}</td>
        <td>{t(`mail.admin.rules.act.${rule.action.type}`)}{rule.action.tag ? ` (${rule.action.tag})` : rule.action.routeTo ? ` (${rule.action.routeTo})` : ""}</td>
        <td><input type="checkbox" checked={rule.enabled} disabled={busy} aria-label={t("mail.admin.rules.toggle", { name: rule.name })} onChange={() => void toggleEnabled(rule)}/></td>
        <td><button type="button" className="ad-link" disabled={busy} onClick={() => void remove(rule.id)}>{t("mail.admin.rules.delete")}</button></td>
      </tr>)}</tbody>
    </table> : <div className="ad-value">{t("mail.admin.none")}</div>}
    <form className="ad-filters ad-audit-filters" onSubmit={event => { event.preventDefault(); void create(); }}>
      <label className="ad-field">{t("mail.admin.rules.name")}
        <input className="ad-input" required value={name} onChange={event => setName(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.rules.direction")}
        <SelectControl className="ad-input" value={direction} onChange={event => setDirection(event.target.value as MailRuleDirection)}>
          <option value="both">{t("mail.admin.rules.dir.both")}</option>
          <option value="inbound">{t("mail.admin.rules.dir.inbound")}</option>
          <option value="outbound">{t("mail.admin.rules.dir.outbound")}</option>
        </SelectControl></label>
      <label className="ad-field">{t("mail.admin.rules.senderDomain")}
        <input className="ad-input" value={senderDomain} placeholder={t("mail.admin.rules.domainPlaceholder")} onChange={event => setSenderDomain(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.rules.subjectContains")}
        <input className="ad-input" value={subjectContains} onChange={event => setSubjectContains(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.rules.attachmentContains")}
        <input className="ad-input" value={attachmentNameContains} onChange={event => setAttachmentNameContains(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.rules.action")}
        <SelectControl className="ad-input" value={actionType} onChange={event => setActionType(event.target.value as MailRuleActionType)}>
          <option value="quarantine">{t("mail.admin.rules.act.quarantine")}</option>
          <option value="reject">{t("mail.admin.rules.act.reject")}</option>
          <option value="tag">{t("mail.admin.rules.act.tag")}</option>
          <option value="route">{t("mail.admin.rules.act.route")}</option>
        </SelectControl></label>
      {actionType !== "quarantine" && <label className="ad-field">{t(`mail.admin.rules.value.${actionType}`)}
        <input className="ad-input" required={actionType === "tag" || actionType === "route"} value={actionValue} onChange={event => setActionValue(event.target.value)}/></label>}
      <button type="submit" className="ad-button" disabled={busy || !name.trim()}>{t("mail.admin.rules.create")}</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </>;
}

/** Admin › Apps › Mail: Organization-wide outgoing SMTP mail gateway (BP22). */
export function GatewayAdmin() {
  const t = useT();
  const [config, setConfig] = useState<MailGatewayConfig>();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string }>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    void mailApi.gateway().then(setConfig, failure => setError(errorText(failure)));
  }, []);

  async function save() {
    if (!config || busy) return;
    setBusy(true); setError(""); setNotice(""); setTestResult(undefined);
    try {
      const updated = await mailApi.setGateway({
        enabled: config.enabled,
        host: config.host ?? "",
        port: config.port,
        security: config.security,
        user: config.user ?? "",
        from: config.from ?? "",
        fromName: config.fromName ?? "",
        ...(secret ? { secret } : {}),
      });
      setConfig(updated);
      setSecret("");
      setNotice(t("mail.admin.saved"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    if (testing) return;
    setTesting(true); setError(""); setTestResult(undefined);
    try {
      const outcome = await mailApi.testGateway();
      setTestResult({ ok: outcome.ok, detail: outcome.detail });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setTesting(false);
    }
  }

  if (!config) return error ? <p className="ad-error" role="alert">{error}</p> : <LoadingBar label={t("mail.admin.loading")}/>;
  const gatewayBrand = detectMailBrand({ host: config.host, address: config.from });
  return <form className="ad-edit" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="ad-value">
      {gatewayBrand && <><MailProviderMark brand={gatewayBrand} size={18}/>{" "}</>}
      <span className={`ad-status${config.ready ? "" : config.enabled ? " refused" : " not_loaded"}`}>
        {t(config.ready ? "mail.admin.gateway.ready" : config.enabled ? "mail.admin.gateway.incomplete" : "mail.admin.gateway.off")}
      </span>
      {gatewayBrand && <span className="ad-hint"> · {t(mailBrandLabelKey(gatewayBrand))}</span>}
      {config.reason && <span className="ad-hint"> · {config.reason}</span>}
    </div>
    <label className="ad-field">
      <input type="checkbox" checked={config.enabled} disabled={busy} onChange={event => setConfig({ ...config, enabled: event.target.checked })}/>
      {" "}{t("mail.admin.gateway.enable")}
    </label>
    <div className="ad-filters ad-audit-filters">
      <label className="ad-field">{t("mail.admin.gateway.host")}
        <TextField className="ad-input" value={config.host ?? ""} placeholder={t("mail.admin.gateway.hostPlaceholder")} disabled={busy}
          onChange={event => setConfig({ ...config, host: event.target.value })}/></label>
      <label className="ad-field">{t("mail.admin.gateway.port")}
        <TextField className="ad-input" type="number" min={1} max={65535} value={config.port} disabled={busy}
          onChange={event => setConfig({ ...config, port: Number(event.target.value) || 587 })}/></label>
      <label className="ad-field">{t("mail.admin.gateway.security")}
        <SelectControl className="ad-input" value={config.security} disabled={busy}
          onChange={event => setConfig({ ...config, security: event.target.value as MailGatewayConfig["security"] })}>
          <option value="starttls">{t("mail.add.starttls")}</option>
          <option value="tls">{t("mail.add.tls")}</option>
          <option value="none">{t("mail.add.none")}</option>
        </SelectControl></label>
      <label className="ad-field">{t("mail.admin.gateway.user")}
        <TextField className="ad-input" value={config.user ?? ""} disabled={busy}
          onChange={event => setConfig({ ...config, user: event.target.value })}/></label>
      <label className="ad-field">{t("mail.admin.gateway.secret")}
        <TextField className="ad-input" type="password" value={secret} placeholder={config.hasSecret ? t("mail.admin.gateway.secretSet") : ""} disabled={busy}
          onChange={event => setSecret(event.target.value)}/></label>
      <label className="ad-field">{t("mail.admin.gateway.from")}
        <TextField className="ad-input" type="email" value={config.from ?? ""} placeholder={t("mail.admin.gateway.fromPlaceholder")} disabled={busy}
          onChange={event => setConfig({ ...config, from: event.target.value })}/></label>
      <label className="ad-field">{t("mail.admin.gateway.fromName")}
        <TextField className="ad-input" value={config.fromName ?? ""} placeholder={t("mail.admin.gateway.fromNamePlaceholder")} disabled={busy}
          onChange={event => setConfig({ ...config, fromName: event.target.value })}/></label>
    </div>
    <div className="ad-actions">
      <button type="submit" className="ad-button" disabled={busy}>{t("mail.admin.gateway.save")}</button>
      <button type="button" className="ad-button" disabled={testing || !config.host} onClick={() => void runTest()}>{testing ? t("mail.admin.testing") : t("mail.admin.gateway.test")}</button>
    </div>
    {testResult && <p role="status"><span className={`ad-status${testResult.ok ? "" : " refused"}`}>{t(testResult.ok ? "mail.admin.passed" : "mail.admin.failed")}</span> {testResult.detail}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
  </form>;
}
