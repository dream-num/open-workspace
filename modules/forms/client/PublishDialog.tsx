import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Copy, Link, Lock, X } from "@open-workspace/client-core/ui/icons";
import {
  evaluateSignInRequirement,
  type EffectiveFormsPolicy,
  type FormAudience,
  type FormAudienceKind,
  type FormDefinition,
} from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

interface PublishDialogProps {
  form: FormDefinition;
  onUpdated: (form: FormDefinition) => void;
  onClose: () => void;
}

export function PublishDialog({ form, onUpdated, onClose }: PublishDialogProps) {
  const t = useT();
  const [policy, setPolicy] = useState<EffectiveFormsPolicy | null>(null);
  const [kind, setKind] = useState<FormAudienceKind>(form.publishing.audience.kind);
  const [idList, setIdList] = useState(() => {
    const a = form.publishing.audience;
    if (a.kind === "users") return (a.userIds ?? []).join(", ");
    if (a.kind === "groups") return (a.groupIds ?? []).join(", ");
    if (a.kind === "org_roles") return (a.orgRoleIds ?? []).join(", ");
    if (a.kind === "departments") return (a.departments ?? []).map((d) => d.departmentId).join(", ");
    return "";
  });
  const [includeDescendants, setIncludeDescendants] = useState(
    form.publishing.audience.departments?.[0]?.includeDescendants ?? true,
  );
  const [prefillValues, setPrefillValues] = useState<Record<string, string>>({});
  const [prefillUrl, setPrefillUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void formsApi.policy().then(setPolicy).catch(() => undefined);
  }, []);

  const signInReq = evaluateSignInRequirement(form);

  const buildAudience = (): FormAudience => {
    const tokens = idList.split(",").map((s) => s.trim()).filter(Boolean);
    switch (kind) {
      case "users": return { kind: "users", userIds: tokens };
      case "groups": return { kind: "groups", groupIds: tokens };
      case "org_roles": return { kind: "org_roles", orgRoleIds: tokens };
      case "departments": return { kind: "departments", departments: tokens.map((departmentId) => ({ departmentId, includeDescendants })) };
      case "public": return { kind: "public" };
      default: return { kind: "organization" };
    }
  };

  const handlePublish = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await formsApi.publish({ id: form.id, audience: buildAudience() });
      onUpdated(res.form);
      setMessage(t("forms.publish.publishedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCloseForm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await formsApi.unpublish({ id: form.id, status: "closed", lockRecords: true });
      onUpdated(res.form);
      setMessage(t("forms.publish.closedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBuildPrefill = async () => {
    setError(null);
    try {
      const clean = Object.fromEntries(Object.entries(prefillValues).filter(([, v]) => v.trim()));
      const res = await formsApi.buildPrefill(form.id, clean);
      setPrefillUrl(`${window.location.origin}/${res.url}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const respondLink = form.publicToken && form.publishing.audience.kind === "public"
    ? `${window.location.origin}/#/public-forms/${form.publicToken}`
    : `${window.location.origin}/#/forms/${form.id}/respond`;

  return (
    <div className="fm-dialog-backdrop" role="dialog" aria-modal="true" aria-label={t("forms.publish.title")}>
      <div className="fm-dialog">
        <div className="fm-dialog-head">
          <h2>{t("forms.publish.title")}</h2>
          <button type="button" className="fm-btn fm-btn-sm" aria-label={t("forms.action.close")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="fm-field">
          <label htmlFor="fm-audience-kind">{t("forms.publish.audienceLabel")}</label>
          <select
            id="fm-audience-kind"
            className="fm-select"
            value={kind}
            onChange={(e) => setKind(e.target.value as FormAudienceKind)}
          >
            <option value="organization">{t("forms.audience.organization")}</option>
            <option value="users">{t("forms.audience.users")}</option>
            <option value="groups">{t("forms.audience.groups")}</option>
            <option value="org_roles">{t("forms.audience.orgRoles")}</option>
            <option value="departments">{t("forms.audience.departments")}</option>
            <option value="public" disabled={policy !== null && !policy.publicAllowed.value}>
              {t("forms.audience.public")}
            </option>
          </select>
        </div>

        {(kind === "users" || kind === "groups" || kind === "org_roles" || kind === "departments") && (
          <div className="fm-col">
            <div className="fm-field">
              <label htmlFor="fm-audience-ids">{t("forms.publish.targetIdsLabel")}</label>
              <input
                id="fm-audience-ids"
                className="fm-input"
                value={idList}
                onChange={(e) => setIdList(e.target.value)}
              />
            </div>
            {kind === "departments" && (
              <label className="fm-toggle">
                <input
                  type="checkbox"
                  checked={includeDescendants}
                  onChange={(e) => setIncludeDescendants(e.target.checked)}
                />
                <span>{t("forms.publish.includeDescendants")}</span>
              </label>
            )}
          </div>
        )}

        {kind === "public" && signInReq.required && (
          <div className="fm-banner fm-banner-error">
            <Lock size={14} /> {t("forms.publish.signInRequiredWarning")}
          </div>
        )}

        {form.status === "published" && (
          <div className="fm-field">
            <label htmlFor="fm-respond-link">{t("forms.publish.linkLabel")}</label>
            <div className="fm-row">
              <input id="fm-respond-link" className="fm-input" readOnly value={respondLink} />
              <button
                type="button"
                className="fm-btn"
                onClick={() => void navigator.clipboard?.writeText(respondLink)}
              >
                <Copy size={14} /> {t("forms.action.copy")}
              </button>
            </div>
          </div>
        )}

        <details>
          <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 500 }}>{t("forms.publish.prefillHeading")}</summary>
          <div className="fm-col" style={{ marginTop: 10 }}>
            {form.questions.filter((q) => q.type !== "file_upload" && q.type !== "line_items").slice(0, 6).map((q) => (
              <div key={q.id} className="fm-field">
                <label>{q.title}</label>
                <input
                  className="fm-input"
                  value={prefillValues[q.id] ?? ""}
                  onChange={(e) => setPrefillValues((prev) => ({ ...prev, [q.id]: e.target.value }))}
                />
              </div>
            ))}
            <button type="button" className="fm-btn fm-btn-sm" onClick={() => void handleBuildPrefill()}>
              <Link size={14} /> {t("forms.publish.generatePrefill")}
            </button>
            {prefillUrl && <input className="fm-input" readOnly value={prefillUrl} />}
          </div>
        </details>

        {message && <div className="fm-banner fm-banner-success" role="status">{message}</div>}
        {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}

        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          {form.status === "published" ? (
            <button type="button" className="fm-btn fm-btn-danger" disabled={busy} onClick={() => void handleCloseForm()}>
              {t("forms.publish.closeForm")}
            </button>
          ) : <span />}
          <div className="fm-row">
            <button type="button" className="fm-btn" onClick={onClose}>{t("forms.action.close")}</button>
            <button type="button" className="fm-btn fm-btn-primary" disabled={busy} onClick={() => void handlePublish()}>
              {t("forms.publish.publishButton")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
