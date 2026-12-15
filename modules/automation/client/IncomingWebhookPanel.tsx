import { useEffect, useId, useState } from "react";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import {
  DEFAULT_WEBHOOK_MAX_BODY_BYTES,
  DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE,
  INCOMING_WEBHOOK_STARTER_KEY,
  MAX_WEBHOOK_BODY_BYTES,
  MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE,
  MIN_WEBHOOK_MAX_BODY_BYTES,
  MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE,
  payloadSchemaProblem,
  type IncomingWebhookEncoding,
  type IncomingWebhookHmacMode,
  type IncomingWebhookRunAsKind,
  type IncomingWebhookView,
  type ProviderHmacConfig,
  type ProviderTimestampFormat,
} from "@open-workspace/automation-contracts/incoming-webhooks";
import { useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, CircleAlert, Copy, KeyRound, RefreshCw, ShieldCheck, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useAutomationAdminPrivileges, useLoaded } from "./api";

const DEFAULT_SCHEMA_TEXT = JSON.stringify({ type: "object", properties: {} }, null, 2);

/**
 * Starter configuration panel for incoming-webhook flows (BP52 Step C):
 * displays/copies the unique unauthenticated webhook URL, reveals the signing secret ONCE on create or rotate,
 * configures Standard Webhooks vs custom Provider HMAC, edits the payload JSON Schema, sets body size & rate limits,
 * selects execution identity (Flow owner or administrator-bound Service account), and surfaces org/department policy.
 */
export function IncomingWebhookPanel({
  file,
  definition,
  editable,
  onChange,
}: {
  file: string;
  definition: FlowDocument;
  editable: boolean;
  onChange(definition: FlowDocument): void;
}) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const principal = useSession()?.principal;
  const { canManageFlows } = useAutomationAdminPrivileges();
  const administrator = principal?.kind === "person" && !principal.via && canManageFlows;

  const loaded = useLoaded(() => api.webhooks(file), [file]);
  const accounts = useLoaded(
    () => (administrator ? api.serviceAccounts() : Promise.resolve([])),
    [administrator],
  );

  const webhook: IncomingWebhookView | undefined = loaded.value?.webhooks[0];
  const policyAllowed = loaded.value?.policyAllowed ?? true;
  const policyReason = loaded.value?.policyReason ?? webhook?.policyReason;

  // Transient one-time secret shown ONLY immediately after create or rotate, never persisted.
  const [oneTimeSecret, setOneTimeSecret] = useState<string>();
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  // Editable form state synced from server webhook (or initial flow input schema).
  const [hmacMode, setHmacMode] = useState<IncomingWebhookHmacMode>("standard_webhooks");
  const [signatureHeader, setSignatureHeader] = useState("X-Hub-Signature-256");
  const [signaturePrefix, setSignaturePrefix] = useState("sha256=");
  const [encoding, setEncoding] = useState<IncomingWebhookEncoding>("hex");
  const [timestampHeader, setTimestampHeader] = useState("");
  const [timestampPayloadFormat, setTimestampPayloadFormat] = useState<ProviderTimestampFormat>("timestamp.raw");
  const [replayIdHeader, setReplayIdHeader] = useState("");
  const [schemaText, setSchemaText] = useState<string>(() => {
    const doc = definition.input?.schema?.document;
    return doc ? JSON.stringify(doc, null, 2) : DEFAULT_SCHEMA_TEXT;
  });
  const [maxBodyBytes, setMaxBodyBytes] = useState(DEFAULT_WEBHOOK_MAX_BODY_BYTES);
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState(DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE);
  const [runAsKind, setRunAsKind] = useState<IncomingWebhookRunAsKind>("owner");
  const [runAsId, setRunAsId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!webhook) return;
    setHmacMode(webhook.hmacMode);
    const cfg = webhook.hmacConfig as Partial<ProviderHmacConfig>;
    setSignatureHeader(cfg.signatureHeader ?? "X-Hub-Signature-256");
    setSignaturePrefix(cfg.signaturePrefix ?? (cfg.signatureHeader ? "" : "sha256="));
    setEncoding(cfg.encoding ?? "hex");
    setTimestampHeader(cfg.timestampHeader ?? "");
    setTimestampPayloadFormat(cfg.timestampPayloadFormat ?? "timestamp.raw");
    setReplayIdHeader(cfg.replayIdHeader ?? "");
    setSchemaText(JSON.stringify(webhook.payloadSchema ?? { type: "object" }, null, 2));
    setMaxBodyBytes(webhook.maxBodyBytes);
    setRateLimitPerMinute(webhook.rateLimitPerMinute);
    setRunAsKind(webhook.runAsKind);
    setRunAsId(webhook.runAsKind === "service_account" ? webhook.runAsId : "");
    setEnabled(webhook.enabled);
  }, [webhook?.id, webhook?.updatedAt]);

  const parseSchema = (): { ok: true; schema: Record<string, unknown> } | { ok: false; message: string } => {
    const trimmed = schemaText.trim();
    if (!trimmed) return { ok: true, schema: { type: "object" } };
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const issue = payloadSchemaProblem(parsed);
      if (issue) return { ok: false, message: issue };
      return { ok: true, schema: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, message: t("flows.panel.notJson") };
    }
  };

  const schemaCheck = parseSchema();

  const syncDefinition = (savedWebhookId: string | undefined, payloadSchema: Record<string, unknown>) => {
    const metadata = { ...(definition.document.metadata ?? {}) } as Record<string, unknown>;
    metadata[INCOMING_WEBHOOK_STARTER_KEY] = savedWebhookId
      ? { enabled: true, webhookId: savedWebhookId }
      : { enabled: true };
    const next: FlowDocument = {
      ...definition,
      document: { ...definition.document, metadata },
      input: { schema: { format: "json", document: payloadSchema } },
    };
    delete next.schedule;
    onChange(next);
  };

  const buildHmacConfig = (): ProviderHmacConfig | undefined => {
    if (hmacMode !== "provider_hmac") return undefined;
    const cfg: ProviderHmacConfig = {
      signatureHeader: signatureHeader.trim(),
      encoding,
    };
    if (signaturePrefix) cfg.signaturePrefix = signaturePrefix;
    if (timestampHeader.trim()) {
      cfg.timestampHeader = timestampHeader.trim();
      cfg.timestampPayloadFormat = timestampPayloadFormat;
    }
    if (replayIdHeader.trim()) cfg.replayIdHeader = replayIdHeader.trim();
    return cfg;
  };

  const copyText = async (value: string, which: "url" | "secret") => {
    await navigator.clipboard?.writeText(value).catch(() => undefined);
    if (which === "url") {
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } else {
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    }
  };

  const create = async () => {
    if (busy || !schemaCheck.ok) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const created = await api.createWebhook({
        flowId: file,
        hmacMode,
        ...(hmacMode === "provider_hmac" ? { hmacConfig: buildHmacConfig() } : {}),
        payloadSchema: schemaCheck.schema,
        maxBodyBytes,
        rateLimitPerMinute,
        runAsKind,
        ...(runAsKind === "service_account" ? { runAsId } : {}),
        enabled,
      });
      setOneTimeSecret(created.secret);
      syncDefinition(created.id, created.payloadSchema as Record<string, unknown>);
      await loaded.reload();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!webhook || busy || !schemaCheck.ok) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const onlyDisabling = !policyAllowed && webhook.enabled && !enabled;
      const updated = await api.updateWebhook(onlyDisabling ? { id: webhook.id, enabled: false } : {
        id: webhook.id,
        hmacMode,
        ...(hmacMode === "provider_hmac" ? { hmacConfig: buildHmacConfig() } : {}),
        payloadSchema: schemaCheck.schema,
        maxBodyBytes,
        rateLimitPerMinute,
        runAsKind,
        ...(runAsKind === "service_account" ? { runAsId } : {}),
        enabled,
      });
      syncDefinition(updated.id, updated.payloadSchema as Record<string, unknown>);
      setNotice(t("flows.webhook.saved"));
      await loaded.reload();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async () => {
    if (!webhook || busy) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const rotated = await api.rotateWebhookSecret(webhook.id);
      setOneTimeSecret(rotated.secret);
      await loaded.reload();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!webhook || busy) return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      await api.deleteWebhook(webhook.id);
      setOneTimeSecret(undefined);
      syncDefinition(undefined, schemaCheck.ok ? schemaCheck.schema : { type: "object" });
      await loaded.reload();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = editable && !busy && schemaCheck.ok
    && (hmacMode !== "provider_hmac" || signatureHeader.trim().length > 0)
    && (runAsKind !== "service_account" || runAsId.trim().length > 0);

  return <div className="fl-wh-panel">
    <p className="fl-field-hint">{t("flows.webhook.lead")}</p>

    {!policyAllowed && <div className="fl-wh-policy-banner" role="alert">
      <CircleAlert size={18}/>
      <div>
        <strong>{t("flows.webhook.policyDisabledTitle")}</strong>
        <p>{policyReason ?? t("flows.webhook.policyDisabledLead")}</p>
      </div>
    </div>}

    {Boolean(loaded.error) && <p className="fl-field-problem" role="alert">{errorText(loaded.error)}</p>}
    {problem && <p className="fl-field-problem" role="alert">{problem}</p>}
    {notice && <p className="fl-field-hint" role="status">{notice}</p>}

    {oneTimeSecret && <div className="fl-wh-secret-box" role="status" aria-label={t("flows.webhook.secretOnceTitle")}>
      <div className="fl-wh-secret-head">
        <strong><KeyRound size={16}/>{t("flows.webhook.secretOnceTitle")}</strong>
        <button type="button" className="fl-icon-button" aria-label={t("flows.webhook.dismissSecret")} onClick={() => setOneTimeSecret(undefined)}>
          <X size={16}/>
        </button>
      </div>
      <p className="fl-wh-secret-note">{t("flows.webhook.secretOnceNotice")}</p>
      <div className="fl-wh-copy-row">
        <input className="fl-wh-mono" readOnly aria-label={t("flows.webhook.signingSecret")} value={oneTimeSecret}/>
        <button type="button" className="fl-button" onClick={() => void copyText(oneTimeSecret, "secret")}>
          {copiedSecret ? <Check size={16}/> : <Copy size={16}/>}
          {copiedSecret ? t("flows.webhook.copied") : t("flows.webhook.copySecret")}
        </button>
      </div>
    </div>}

    {webhook && <div className="fl-wh-endpoint-card">
      <div className="fl-field">
        <label htmlFor={`${id}-url`}>{t("flows.webhook.url")}</label>
        <div className="fl-wh-copy-row">
          <input id={`${id}-url`} className="fl-wh-mono" readOnly value={webhook.url}/>
          <button type="button" className="fl-button" onClick={() => void copyText(webhook.url, "url")}>
            {copiedUrl ? <Check size={16}/> : <Copy size={16}/>}
            {copiedUrl ? t("flows.webhook.copied") : t("flows.webhook.copyUrl")}
          </button>
        </div>
        <p className="fl-field-hint">{t("flows.webhook.urlHint")}</p>
      </div>

      <div className="fl-wh-secret-status">
        <span className="fl-wh-status-text"><ShieldCheck size={16}/>{t("flows.webhook.secretHidden")}</span>
        <button type="button" className="fl-button" disabled={!editable || busy} onClick={() => void rotate()}>
          <RefreshCw size={16}/>{t("flows.webhook.rotateSecret")}
        </button>
      </div>

      <p className="fl-field-hint">
        {t("flows.webhook.runningAs", { name: webhook.runAsName })}
        {webhook.rotatedAt ? ` · ${t("flows.webhook.rotatedAt", { when: formatWhen(webhook.rotatedAt, locale) })}` : ""}
        {webhook.lastTriggeredAt ? ` · ${t("flows.webhook.lastTriggered", { when: formatWhen(webhook.lastTriggeredAt, locale) })}` : ""}
      </p>
    </div>}

    <div className="fl-field">
      <label htmlFor={`${id}-hmac-mode`}>{t("flows.webhook.hmacMode")}</label>
      <SelectControl id={`${id}-hmac-mode`} value={hmacMode} disabled={!editable || busy}
        onChange={(event) => setHmacMode(event.target.value as IncomingWebhookHmacMode)}>
        <option value="standard_webhooks">{t("flows.webhook.hmacMode.standard")}</option>
        <option value="provider_hmac">{t("flows.webhook.hmacMode.provider")}</option>
      </SelectControl>
      <p className="fl-field-hint">
        {hmacMode === "standard_webhooks" ? t("flows.webhook.hmacHint.standard") : t("flows.webhook.hmacHint.provider")}
      </p>
    </div>

    {hmacMode === "provider_hmac" && <div className="fl-wh-provider-box">
      <div className="fl-field">
        <label htmlFor={`${id}-sig-header`}>{t("flows.webhook.signatureHeader")} *</label>
        <input id={`${id}-sig-header`} value={signatureHeader} disabled={!editable || busy} placeholder={t("flows.webhook.placeholder.signatureHeader")}
          onChange={(event) => setSignatureHeader(event.target.value)}/>
      </div>
      <div className="fl-wh-two-col">
        <div className="fl-field">
          <label htmlFor={`${id}-sig-prefix`}>{t("flows.webhook.signaturePrefix")}</label>
          <input id={`${id}-sig-prefix`} value={signaturePrefix} disabled={!editable || busy} placeholder={t("flows.webhook.placeholder.signaturePrefix")}
            onChange={(event) => setSignaturePrefix(event.target.value)}/>
        </div>
        <div className="fl-field">
          <label htmlFor={`${id}-encoding`}>{t("flows.webhook.encoding")}</label>
          <SelectControl id={`${id}-encoding`} value={encoding} disabled={!editable || busy}
            onChange={(event) => setEncoding(event.target.value as IncomingWebhookEncoding)}>
            <option value="hex">{t("flows.webhook.encoding.hex")}</option>
            <option value="base64">{t("flows.webhook.encoding.base64")}</option>
          </SelectControl>
        </div>
      </div>
      <div className="fl-wh-two-col">
        <div className="fl-field">
          <label htmlFor={`${id}-ts-header`}>{t("flows.webhook.timestampHeader")}</label>
          <input id={`${id}-ts-header`} value={timestampHeader} disabled={!editable || busy} placeholder={t("flows.webhook.placeholder.timestampHeader")}
            onChange={(event) => setTimestampHeader(event.target.value)}/>
        </div>
        <div className="fl-field">
          <label htmlFor={`${id}-ts-format`}>{t("flows.webhook.timestampFormat")}</label>
          <SelectControl id={`${id}-ts-format`} value={timestampPayloadFormat} disabled={!editable || busy || !timestampHeader.trim()}
            onChange={(event) => setTimestampPayloadFormat(event.target.value as ProviderTimestampFormat)}>
            <option value="raw">{t("flows.webhook.timestampFormat.raw")}</option>
            <option value="timestamp.raw">{t("flows.webhook.timestampFormat.timestampRaw")}</option>
          </SelectControl>
        </div>
      </div>
      <div className="fl-field">
        <label htmlFor={`${id}-replay-header`}>{t("flows.webhook.replayIdHeader")}</label>
        <input id={`${id}-replay-header`} value={replayIdHeader} disabled={!editable || busy} placeholder={t("flows.webhook.placeholder.replayIdHeader")}
          onChange={(event) => setReplayIdHeader(event.target.value)}/>
      </div>
    </div>}

    <div className={`fl-field ${schemaCheck.ok ? "" : "invalid"}`}>
      <label htmlFor={`${id}-schema`}>{t("flows.webhook.payloadSchema")}</label>
      <p className="fl-field-hint">{t("flows.webhook.payloadSchemaHint")}</p>
      <textarea id={`${id}-schema`} className="fl-wh-mono" rows={6} value={schemaText} disabled={!editable || busy}
        onChange={(event) => setSchemaText(event.target.value)}/>
      {!schemaCheck.ok && <p className="fl-field-problem" role="note">{schemaCheck.message}</p>}
    </div>

    <div className="fl-wh-two-col">
      <div className="fl-field">
        <label htmlFor={`${id}-max-bytes`}>{t("flows.webhook.maxBodyBytes")}</label>
        <input id={`${id}-max-bytes`} type="number" min={MIN_WEBHOOK_MAX_BODY_BYTES} max={MAX_WEBHOOK_BODY_BYTES}
          value={maxBodyBytes} disabled={!editable || busy}
          onChange={(event) => {
            const parsed = Number(event.target.value);
            if (Number.isFinite(parsed)) setMaxBodyBytes(Math.max(MIN_WEBHOOK_MAX_BODY_BYTES, Math.min(MAX_WEBHOOK_BODY_BYTES, Math.round(parsed))));
          }}/>
      </div>
      <div className="fl-field">
        <label htmlFor={`${id}-rate-limit`}>{t("flows.webhook.rateLimit")}</label>
        <input id={`${id}-rate-limit`} type="number" min={MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE} max={MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE}
          value={rateLimitPerMinute} disabled={!editable || busy}
          onChange={(event) => {
            const parsed = Number(event.target.value);
            if (Number.isFinite(parsed)) setRateLimitPerMinute(Math.max(MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE, Math.min(MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE, Math.round(parsed))));
          }}/>
      </div>
    </div>

    <div className="fl-field">
      <label htmlFor={`${id}-run-as`}>{t("flows.webhook.runAs")}</label>
      <SelectControl id={`${id}-run-as`} value={runAsKind} disabled={!editable || busy || !administrator}
        onChange={(event) => {
          const next = event.target.value as IncomingWebhookRunAsKind;
          setRunAsKind(next);
          if (next === "owner") setRunAsId("");
        }}>
        <option value="owner">{t("flows.webhook.runAs.owner")}</option>
        {administrator && <option value="service_account">{t("flows.webhook.runAs.serviceAccount")}</option>}
      </SelectControl>
      <p className="fl-field-hint">{t("flows.webhook.runAsHint")}</p>
    </div>

    {runAsKind === "service_account" && <div className="fl-field">
      <label htmlFor={`${id}-service-account`}>{t("flows.webhook.serviceAccount")} *</label>
      <SelectControl id={`${id}-service-account`} value={runAsId} disabled={!editable || busy || !administrator}
        onChange={(event) => setRunAsId(event.target.value)}>
        <option value="">{t("flows.orgApprovals.chooseAccount")}</option>
        {(accounts.value ?? []).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
      </SelectControl>
      {accounts.value && accounts.value.length === 0 && <p className="fl-field-hint">{t("flows.orgApprovals.noAccounts")}</p>}
    </div>}

    {webhook && <label className="fl-check">
      <input type="checkbox" checked={enabled} disabled={!editable || busy} onChange={(event) => setEnabled(event.target.checked)}/>
      {t("flows.webhook.enabled")}
    </label>}

    <div className="fl-wh-actions">
      {!webhook ? <button type="button" className="fl-button primary" disabled={!canSubmit || !policyAllowed} onClick={() => void create()}>
        {t("flows.webhook.create")}
      </button> : <>
        <button type="button" className="fl-button primary" disabled={!canSubmit || (!policyAllowed && !(webhook.enabled && !enabled))} onClick={() => void save()}>
          {t("flows.webhook.save")}
        </button>
        <button type="button" className="fl-button" disabled={!editable || busy} onClick={() => void remove()}>
          <Trash2 size={16}/>{t("flows.webhook.delete")}
        </button>
      </>}
    </div>
  </div>;
}
