import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Lock, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds, type AdminMeResult } from "@open-workspace/core/admin-roles";
import {
  aiContentKinds,
  aiExplicitPlacements,
  type AiContentKind,
  type AiDisclosureRecord,
  type AiDisclosureStyleConfig,
  type AiExplicitPlacement,
  type AiExplicitStyle,
  type AiTextMark,
  type EffectiveAiDisclosurePolicy,
} from "@open-workspace/core/ai-disclosure";
import { administers } from "@open-workspace/core/organization";
import "./models.css";

interface PolicyResponse extends EffectiveAiDisclosurePolicy {
  allowedStylesByKind: Record<AiContentKind, readonly AiExplicitStyle[]>;
}

interface AuditResponse {
  records: AiDisclosureRecord[];
  byModelUse: Record<string, number>;
  byContentKind: Record<string, number>;
  total: number;
}

interface InspectResponse {
  containsAiGenerated: boolean;
  standards: string[];
  modelUse?: string;
  generatedAt?: string;
  humanEdited?: boolean;
  serviceProviderCode?: string;
  explicitLabel?: string;
  textMarks?: AiTextMark[];
  details?: Record<string, unknown>;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export default function AiDisclosurePage(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const principal = who?.principal;
  const modelsConfigured = Boolean(who?.modelsConfigured);
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const [adminMe, setAdminMe] = useState<AdminMeResult | null | undefined>(undefined);

  const [policy, setPolicy] = useState<PolicyResponse | null>(null);
  const [explicitEnabled, setExplicitEnabled] = useState(true);
  const [implicitEnabled, setImplicitEnabled] = useState(true);
  const [interactionEnabled, setInteractionEnabled] = useState(true);
  const [serviceProviderCode, setServiceProviderCode] = useState("");
  const [styles, setStyles] = useState<Record<AiContentKind, AiDisclosureStyleConfig> | null>(null);

  const [audit, setAudit] = useState<AuditResponse | null>(null);
  const [filterModelUse, setFilterModelUse] = useState("");
  const [filterKind, setFilterKind] = useState<"" | AiContentKind>("");

  const [inspectFileId, setInspectFileId] = useState("");
  const [inspectResult, setInspectResult] = useState<InspectResponse | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    void capability<AdminMeResult>("admin.me", {})
      .then((res) => { if (alive) setAdminMe(res); })
      .catch(() => { if (alive) setAdminMe(null); });
    return () => { alive = false; };
  }, []);

  const canManage = Boolean(
    deployment
    || administers(principal?.workspace?.role)
    || adminMe?.isUnrestrictedAdmin
    || adminMe?.privileges.includes(adminPrivilegeIds.modelsDisclosureManage),
  );

  const applyPolicy = useCallback((res: PolicyResponse) => {
    setPolicy(res);
    setExplicitEnabled(res.explicitEnabled);
    setImplicitEnabled(res.implicitEnabled);
    setInteractionEnabled(res.interactionEnabled);
    setServiceProviderCode(res.serviceProviderCode ?? "");
    setStyles(structuredClone(res.styles));
  }, []);

  const loadAudit = useCallback(async (modelUse: string, contentKind: "" | AiContentKind) => {
    const res = await capability<AuditResponse>("models.disclosure.audit.list", {
      ...(modelUse.trim() ? { modelUse: modelUse.trim() } : {}),
      ...(contentKind ? { contentKind } : {}),
      limit: 100,
    });
    setAudit(res);
  }, []);

  const load = useCallback(async () => {
    if (!canManage) return;
    setFailure("");
    try {
      const [pol, aud] = await Promise.all([
        capability<PolicyResponse>("models.disclosure.policy.get", {}),
        capability<AuditResponse>("models.disclosure.audit.list", { limit: 100 }),
      ]);
      applyPolicy(pol);
      setAudit(aud);
    } catch (err) {
      setFailure(errorText(err));
    }
  }, [canManage, applyPolicy]);

  useEffect(() => {
    if (adminMe !== undefined && canManage) void load();
  }, [adminMe, canManage, load]);

  async function savePolicy(event: FormEvent) {
    event.preventDefault();
    if (!styles) return;
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const updated = await capability<PolicyResponse>("models.disclosure.policy.set", {
        explicitEnabled,
        implicitEnabled,
        interactionEnabled,
        serviceProviderCode: serviceProviderCode.trim(),
        styles,
      });
      applyPolicy(updated);
      setNotice(t("models.disclosure.saved"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function runAuditFilter(event: FormEvent) {
    event.preventDefault();
    setFailure("");
    try {
      await loadAudit(filterModelUse, filterKind);
    } catch (err) {
      setFailure(errorText(err));
    }
  }

  async function inspectByFileId(event: FormEvent) {
    event.preventDefault();
    if (!inspectFileId.trim()) return;
    setInspectBusy(true);
    setFailure("");
    try {
      const res = await capability<InspectResponse>("models.disclosure.inspect", {
        fileId: inspectFileId.trim(),
      });
      setInspectResult(res);
    } catch (err) {
      setFailure(errorText(err));
      setInspectResult(null);
    } finally {
      setInspectBusy(false);
    }
  }

  async function inspectLocalFile(event: ChangeEvent<HTMLInputElement>) {
    const picked = event.target.files?.[0];
    if (!picked) return;
    setInspectBusy(true);
    setFailure("");
    try {
      const buf = await picked.arrayBuffer();
      const res = await capability<InspectResponse>("models.disclosure.inspect", {
        contentBase64: arrayBufferToBase64(buf),
        mediaType: picked.type || undefined,
        filename: picked.name,
      });
      setInspectResult(res);
    } catch (err) {
      setFailure(errorText(err));
      setInspectResult(null);
    } finally {
      setInspectBusy(false);
      event.target.value = "";
    }
  }

  function updateKindStyle(kind: AiContentKind, patch: Partial<AiDisclosureStyleConfig>) {
    setStyles((prev) => (prev ? { ...prev, [kind]: { ...prev[kind], ...patch } } : prev));
  }

  if (adminMe === undefined) {
    return <LoadingBar label={t("models.disclosure.loading")}/>;
  }
  if (!canManage) {
    return <p className="ad-message" role="alert">{t("models.disclosure.forbidden")}</p>;
  }

  const regimeKey = policy ? `models.disclosure.regime.${policy.jurisdiction.regime}` : "";
  const locks = policy?.locks;

  return (
    <div className="md-disclosure-page" data-testid="ai-disclosure-page">
      <header className="md-disclosure-head">
        <h1>{t("models.disclosure.title")}</h1>
        <p className="ad-lead">{t("models.disclosure.lead")}</p>
      </header>

      {!modelsConfigured && (
        <p className="md-notice" role="status" data-testid="ai-disclosure-no-model-notice">
          {t("models.disclosure.noModelNotice")}
        </p>
      )}

      {failure && <p className="ad-error" role="alert" data-testid="ai-disclosure-error">{failure}</p>}
      {notice && <p className="ad-notice" role="status" data-testid="ai-disclosure-notice">{notice}</p>}

      {policy && (
        <section className="ad-card md-disclosure-regime" data-testid="ai-disclosure-regime-card">
          <div className="md-heading">
            <div>
              <h2>
                <ShieldCheck size={20} aria-hidden="true" />{" "}
                {t("models.disclosure.regimeHeading")}
              </h2>
              <p className="md-sub">
                {t("models.disclosure.regionLine", {
                  region: policy.jurisdiction.regionId,
                  regime: t(regimeKey),
                })}
              </p>
            </div>
            <span className="md-chip" data-testid="ai-disclosure-regime-badge">{t(regimeKey)}</span>
          </div>
          <p className="md-disclosure-citation">{policy.jurisdiction.label}</p>
          {policy.jurisdiction.citation && (
            <p className="md-disclosure-citations" data-testid="ai-disclosure-citation">{policy.jurisdiction.citation}</p>
          )}
          <p className="md-disclosure-immutable">{t("models.disclosure.noRemovalNote")}</p>
        </section>
      )}

      {policy && styles && (
        <form className="ad-card md-disclosure-form" onSubmit={(e) => void savePolicy(e)} data-testid="ai-disclosure-policy-form">
          <h2>{t("models.disclosure.policyHeading")}</h2>

          <div className="md-disclosure-toggles">
            <label className="md-disclosure-toggle">
              <input
                type="checkbox"
                data-testid="ai-disclosure-toggle-explicit"
                checked={explicitEnabled}
                disabled={busy || Boolean(locks?.explicitLocked || locks?.publishedExplicitLocked)}
                onChange={(e) => setExplicitEnabled(e.target.checked)}
              />
              <span>
                <strong>{t("models.disclosure.explicitLabel")}</strong>
                {(locks?.explicitLocked || locks?.publishedExplicitLocked) && (
                  <span className="md-lock-pill" data-testid="ai-disclosure-lock-explicit">
                    <Lock size={14} aria-hidden="true" /> {t("models.disclosure.lockedByLaw")}
                  </span>
                )}
                <small>{t("models.disclosure.explicitHelp")}</small>
              </span>
            </label>

            <label className="md-disclosure-toggle">
              <input
                type="checkbox"
                data-testid="ai-disclosure-toggle-implicit"
                checked={implicitEnabled}
                disabled={busy || Boolean(locks?.implicitLocked)}
                onChange={(e) => setImplicitEnabled(e.target.checked)}
              />
              <span>
                <strong>{t("models.disclosure.implicitLabel")}</strong>
                {locks?.implicitLocked && (
                  <span className="md-lock-pill" data-testid="ai-disclosure-lock-implicit">
                    <Lock size={14} aria-hidden="true" /> {t("models.disclosure.lockedByLaw")}
                  </span>
                )}
                <small>{t("models.disclosure.implicitHelp")}</small>
              </span>
            </label>

            <label className="md-disclosure-toggle">
              <input
                type="checkbox"
                data-testid="ai-disclosure-toggle-interaction"
                checked={interactionEnabled}
                disabled={busy || Boolean(locks?.interactionLocked)}
                onChange={(e) => setInteractionEnabled(e.target.checked)}
              />
              <span>
                <strong>{t("models.disclosure.interactionLabel")}</strong>
                {locks?.interactionLocked && (
                  <span className="md-lock-pill" data-testid="ai-disclosure-lock-interaction">
                    <Lock size={14} aria-hidden="true" /> {t("models.disclosure.lockedByLaw")}
                  </span>
                )}
                <small>{t("models.disclosure.interactionHelp")}</small>
              </span>
            </label>
          </div>

          <label className="md-disclosure-field">
            <span>
              {t("models.disclosure.providerCodeLabel")}
              {policy.jurisdiction.serviceProviderCodeRequired && (
                <> — <em className="md-required-note">{t("models.disclosure.providerCodeRequired")}</em></>
              )}
            </span>
            <input
              type="text"
              data-testid="ai-disclosure-provider-code"
              value={serviceProviderCode}
              placeholder={t("models.disclosure.providerCodePlaceholder")}
              maxLength={128}
              disabled={busy}
              onChange={(e) => setServiceProviderCode(e.target.value)}
            />
            <small>{t("models.disclosure.providerCodeHelp")}</small>
          </label>

          <h3>{t("models.disclosure.stylesHeading")}</h3>
          <div className="md-disclosure-table-wrap">
            <table className="ad-table ad-records">
              <thead>
                <tr>
                  <th>{t("models.disclosure.colKind")}</th>
                  <th>{t("models.disclosure.colStyle")}</th>
                  <th>{t("models.disclosure.colPlacement")}</th>
                  <th>{t("models.disclosure.colCustomLabel")}</th>
                </tr>
              </thead>
              <tbody>
                {aiContentKinds.map((kind) => {
                  const cfg = styles[kind];
                  const allowed = policy.allowedStylesByKind[kind] ?? [];
                  return (
                    <tr key={kind}>
                      <td className="ad-record-title"><strong>{t(`models.disclosure.kind.${kind}`)}</strong></td>
                      <td data-label={t("models.disclosure.colStyle")}>
                        <SelectControl
                          aria-label={t("models.disclosure.styleFor", { kind: t(`models.disclosure.kind.${kind}`) })}
                          data-testid={`ai-disclosure-style-${kind}`}
                          value={cfg.style}
                          disabled={busy}
                          onChange={(e) => updateKindStyle(kind, { style: e.target.value as AiExplicitStyle })}
                        >
                          {allowed.map((st) => (
                            <option key={st} value={st}>{t(`models.disclosure.style.${st}`)}</option>
                          ))}
                        </SelectControl>
                      </td>
                      <td data-label={t("models.disclosure.colPlacement")}>
                        <SelectControl
                          aria-label={t("models.disclosure.placementFor", { kind: t(`models.disclosure.kind.${kind}`) })}
                          data-testid={`ai-disclosure-placement-${kind}`}
                          value={cfg.placement ?? "inline"}
                          disabled={busy}
                          onChange={(e) => updateKindStyle(kind, { placement: e.target.value as AiExplicitPlacement })}
                        >
                          {aiExplicitPlacements.map((pl) => (
                            <option key={pl} value={pl}>{t(`models.disclosure.placement.${pl}`)}</option>
                          ))}
                        </SelectControl>
                      </td>
                      <td data-label={t("models.disclosure.colCustomLabel")}>
                        <input
                          type="text"
                          aria-label={t("models.disclosure.labelFor", { kind: t(`models.disclosure.kind.${kind}`) })}
                          data-testid={`ai-disclosure-label-${kind}`}
                          value={cfg.label ?? ""}
                          placeholder={t("models.disclosure.defaultLabelPlaceholder")}
                          maxLength={64}
                          disabled={busy}
                          onChange={(e) => updateKindStyle(kind, { label: e.target.value || undefined })}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="ad-actions">
            <button type="submit" className="ad-button primary" disabled={busy} data-testid="ai-disclosure-save">
              {busy ? t("models.disclosure.saving") : t("models.disclosure.save")}
            </button>
          </div>
        </form>
      )}

      <section className="ad-card md-disclosure-inspector" data-testid="ai-disclosure-inspector">
        <h2>{t("models.disclosure.inspectorHeading")}</h2>
        <p className="md-sub">{t("models.disclosure.inspectorLead")}</p>
        <form className="md-disclosure-inspect-row" onSubmit={(e) => void inspectByFileId(e)}>
          <input
            type="text"
            value={inspectFileId}
            placeholder={t("models.disclosure.inspectFileIdPlaceholder")}
            aria-label={t("models.disclosure.inspectFileIdPlaceholder")}
            data-testid="ai-disclosure-inspect-id"
            disabled={inspectBusy}
            onChange={(e) => setInspectFileId(e.target.value)}
          />
          <button type="submit" className="ad-button" disabled={inspectBusy || !inspectFileId.trim()} data-testid="ai-disclosure-inspect-btn">
            {t("models.disclosure.inspectAction")}
          </button>
          <label className="ad-button">
            {t("models.disclosure.inspectUploadAction")}
            <input
              type="file"
              style={{ display: "none" }}
              data-testid="ai-disclosure-inspect-file"
              disabled={inspectBusy}
              onChange={(e) => void inspectLocalFile(e)}
            />
          </label>
        </form>

        {inspectResult && (
          <div className="md-disclosure-inspect-result" data-testid="ai-disclosure-inspect-result">
            <p>
              <strong>
                {inspectResult.containsAiGenerated
                  ? t("models.disclosure.inspectDetected")
                  : t("models.disclosure.inspectNone")}
              </strong>
            </p>
            {inspectResult.containsAiGenerated && (
              <dl className="md-disclosure-dl">
                <dt>{t("models.disclosure.inspectStandards")}</dt>
                <dd>{inspectResult.standards.join(", ") || "—"}</dd>
                <dt>{t("models.disclosure.inspectModelUse")}</dt>
                <dd>{inspectResult.modelUse ?? "—"}</dd>
                <dt>{t("models.disclosure.inspectHumanEdited")}</dt>
                <dd>{inspectResult.humanEdited ? t("models.disclosure.yes") : t("models.disclosure.no")}</dd>
                {inspectResult.serviceProviderCode && (
                  <>
                    <dt>{t("models.disclosure.providerCodeLabel")}</dt>
                    <dd>{inspectResult.serviceProviderCode}</dd>
                  </>
                )}
              </dl>
            )}
          </div>
        )}
      </section>

      <section className="ad-card md-disclosure-audit" data-testid="ai-disclosure-audit">
        <h2>{t("models.disclosure.auditHeading")}</h2>
        <p className="md-sub">{t("models.disclosure.auditPrivacyNote")}</p>

        <form className="md-disclosure-inspect-row" onSubmit={(e) => void runAuditFilter(e)}>
          <input
            type="text"
            value={filterModelUse}
            placeholder={t("models.disclosure.filterModelUse")}
            aria-label={t("models.disclosure.filterModelUse")}
            onChange={(e) => setFilterModelUse(e.target.value)}
          />
          <SelectControl
            aria-label={t("models.disclosure.filterContentKind")}
            value={filterKind}
            onChange={(e) => setFilterKind(e.target.value as "" | AiContentKind)}
          >
            <option value="">{t("models.disclosure.allKinds")}</option>
            {aiContentKinds.map((kind) => (
              <option key={kind} value={kind}>{t(`models.disclosure.kind.${kind}`)}</option>
            ))}
          </SelectControl>
          <button type="submit" className="ad-button">{t("models.disclosure.filterApply")}</button>
        </form>

        {audit && (
          <>
            <div className="md-kpi-grid">
              <div className="md-kpi">
                <span className="md-kpi-label">{t("models.disclosure.auditTotal")}</span>
                <span className="md-kpi-value">{audit.total}</span>
              </div>
              {Object.entries(audit.byContentKind).map(([kind, count]) => (
                <div key={kind} className="md-kpi">
                  <span className="md-kpi-label">{t(`models.disclosure.kind.${kind}`)}</span>
                  <span className="md-kpi-value">{count}</span>
                </div>
              ))}
            </div>
            {audit.records.length === 0 ? (
              <p className="ad-message">{t("models.disclosure.auditEmpty")}</p>
            ) : (
              <div className="md-disclosure-table-wrap">
                <table className="ad-table ad-records">
                  <thead>
                    <tr>
                      <th>{t("models.disclosure.auditColTime")}</th>
                      <th>{t("models.disclosure.auditColUse")}</th>
                      <th>{t("models.disclosure.colKind")}</th>
                      <th>{t("models.disclosure.auditColOrigin")}</th>
                      <th>{t("models.disclosure.inspectStandards")}</th>
                      <th>{t("models.disclosure.inspectHumanEdited")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.records.map((rec) => (
                      <tr key={rec.id}>
                        <td className="ad-record-title">{displayDate(rec.createdAt, locale, { dateStyle: "short", timeStyle: "short" })}</td>
                        <td data-label={t("models.disclosure.auditColUse")}><code>{rec.modelUse}</code></td>
                        <td data-label={t("models.disclosure.colKind")}>{t(`models.disclosure.kind.${rec.contentKind}`)}</td>
                        <td data-label={t("models.disclosure.auditColOrigin")}>{t(`models.disclosure.origin.${rec.sourceOrigin}`)}</td>
                        <td data-label={t("models.disclosure.inspectStandards")}>{rec.standards.join(", ") || "—"}</td>
                        <td data-label={t("models.disclosure.inspectHumanEdited")}>{rec.humanEdited ? t("models.disclosure.yes") : t("models.disclosure.no")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
