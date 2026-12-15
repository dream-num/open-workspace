import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { composing } from "@open-workspace/client-core/text";
import { Check, Copy, Info, Link, Lock, UserPlus, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  evaluateSignInRequirement,
  type EffectiveFormsPolicy,
  type FormAudience,
  type FormAudienceKind,
  type FormDefinition,
} from "@open-workspace/forms-contracts";
import { formsApi, type FormDepartmentOption } from "./api";

interface PublishDialogProps {
  form: FormDefinition;
  onUpdated: (form: FormDefinition) => void;
  onOpenCollaborators?: () => void;
  onClose: () => void;
}

export function PublishDialog({ form, onUpdated, onOpenCollaborators, onClose }: PublishDialogProps) {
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
  const [copiedKey, setCopiedKey] = useState<"main" | "prefill" | null>(null);
  const [departments, setDepartments] = useState<FormDepartmentOption[]>([]);
  const [pickedLabels, setPickedLabels] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const backdropDown = useRef(false);

  useEffect(() => {
    void formsApi.policy().then(setPolicy).catch(() => undefined);
    void formsApi.listDepartments().then(setDepartments).catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !composing(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const selectedTokens = idList.split(",").map((s) => s.trim()).filter(Boolean);
  const addTargetId = (id: string, label?: string) => {
    if (!id) return;
    if (label) setPickedLabels((prev) => ({ ...prev, [id]: label }));
    if (selectedTokens.includes(id)) return;
    setIdList([...selectedTokens, id].join(", "));
  };
  const removeTargetId = (id: string) => {
    setIdList(selectedTokens.filter((x) => x !== id).join(", "));
  };

  const signInReq = evaluateSignInRequirement(form);
  const publicDisabledByPolicy = policy !== null && !policy.publicAllowed.value;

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

  const handleToggleAccepting = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const updated = await formsApi.update({
        id: form.id,
        expectedVersion: form.version,
        publishing: { acceptingResponses: next },
      });
      onUpdated(updated);
      setMessage(next ? t("forms.responses.acceptingOn") : t("forms.responses.acceptingOff"));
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

  const handleCopy = (which: "main" | "prefill", text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopiedKey(which);
    window.setTimeout(() => setCopiedKey((cur) => (cur === which ? null : cur)), 1800);
  };

  const respondLink = form.publicToken && form.publishing.audience.kind === "public"
    ? `${window.location.origin}/#/public-forms/${form.publicToken}`
    : `${window.location.origin}/#/forms/${form.id}/respond`;

  return (
    <div
      className="fm-dialog-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("forms.publish.title")}
      onMouseDown={(e) => {
        backdropDown.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const shouldClose = backdropDown.current && e.target === e.currentTarget;
        backdropDown.current = false;
        if (shouldClose) onClose();
      }}
    >
      <div className="fm-dialog">
        <div className="fm-dialog-head">
          <h2>{t("forms.publish.title")}</h2>
          <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.action.close")} onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="fm-dialog-body">
          <div className="fm-field">
            <label htmlFor="fm-audience-kind">{t("forms.publish.audienceLabel")}</label>
            <SelectControl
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
              <option value="public" disabled={publicDisabledByPolicy}>
                {t("forms.audience.public")}
              </option>
            </SelectControl>
          </div>

          {publicDisabledByPolicy && (
            <div className="fm-banner fm-banner-muted">
              <Info size={14} /> <span>{t("forms.publish.publicPolicyDisabledHint")}</span>
            </div>
          )}

          {(kind === "users" || kind === "groups" || kind === "org_roles" || kind === "departments") && (
            <div className="fm-col">
              {(kind === "users" || kind === "groups") && (
                <div className="fm-field">
                  <label>{kind === "users" ? t("forms.publish.pickUsers") : t("forms.publish.pickGroups")}</label>
                  <PeoplePicker
                    label={kind === "users" ? t("forms.publish.pickUsers") : t("forms.publish.pickGroups")}
                    placeholder={kind === "users" ? t("forms.publish.pickUsersPlaceholder") : t("forms.publish.pickGroupsPlaceholder")}
                    kinds={kind === "users" ? ["person"] : ["group"]}
                    exclude={selectedTokens}
                    onPick={(entry) => addTargetId(entry.id, entry.name)}
                  />
                </div>
              )}
              {kind === "departments" && departments.length > 0 && (
                <div className="fm-field">
                  <label htmlFor="fm-audience-dept-picker">{t("forms.publish.pickDepartments")}</label>
                  <SelectControl
                    id="fm-audience-dept-picker"
                    className="fm-select"
                    value=""
                    onChange={(e) => {
                      const dept = departments.find((d) => d.id === e.target.value);
                      if (dept) addTargetId(dept.id, dept.name);
                    }}
                  >
                    <option value="">{t("forms.publish.selectDepartment")}</option>
                    {departments
                      .filter((d) => !selectedTokens.includes(d.id))
                      .map((d) => (
                        <option key={d.id} value={d.id}>{d.name}</option>
                      ))}
                  </SelectControl>
                </div>
              )}
              {selectedTokens.length > 0 && (
                <div className="fm-chip-list">
                  {selectedTokens.map((tok) => {
                    const deptLabel = departments.find((d) => d.id === tok)?.name;
                    return (
                      <span key={tok} className="fm-chip">
                        {pickedLabels[tok] ?? deptLabel ?? tok}
                        <button
                          type="button"
                          aria-label={t("forms.builder.removeOption")}
                          style={{ background: "none", border: "none", padding: 0, cursor: "pointer", display: "inline-flex", color: "inherit" }}
                          onClick={() => removeTargetId(tok)}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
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
                <label className="fm-switch">
                  <input
                    type="checkbox"
                    className="fm-switch-input"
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
              <Lock size={14} /> <span>{t("forms.publish.signInRequiredWarning")}</span>
            </div>
          )}

          {form.status === "published" && (
            <>
              <div className="fm-setting-row" style={{ paddingBlock: 6 }}>
                <div className="fm-setting-text">
                  <strong>{t("forms.responses.acceptingLabel")}</strong>
                </div>
                <label className="fm-switch">
                  <input
                    type="checkbox"
                    className="fm-switch-input"
                    aria-label={t("forms.responses.acceptingLabel")}
                    disabled={busy}
                    checked={form.publishing.acceptingResponses}
                    onChange={(e) => void handleToggleAccepting(e.target.checked)}
                  />
                </label>
              </div>
              <div className="fm-field">
                <label htmlFor="fm-respond-link">{t("forms.publish.linkLabel")}</label>
                <div className="fm-copy-row">
                  <input id="fm-respond-link" className="fm-input" readOnly value={respondLink} />
                  <button
                    type="button"
                    className="fm-btn"
                    onClick={() => handleCopy("main", respondLink)}
                  >
                    {copiedKey === "main" ? <Check size={14} /> : <Copy size={14} />}
                    {copiedKey === "main" ? t("forms.action.copied") : t("forms.action.copy")}
                  </button>
                </div>
              </div>
            </>
          )}

          {onOpenCollaborators && (
            <div className="fm-subpanel fm-row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div className="fm-col" style={{ gap: 2, flex: 1, minWidth: 180 }}>
                <strong style={{ fontSize: 13 }}>{t("forms.publish.manageCollaborators")}</strong>
                <span style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>
                  {t("forms.publish.collaboratorsHint")}
                </span>
              </div>
              <button
                type="button"
                className="fm-btn fm-btn-sm"
                onClick={() => {
                  onClose();
                  onOpenCollaborators();
                }}
              >
                <UserPlus size={14} /> {t("forms.action.shareCollaborators")}
              </button>
            </div>
          )}

          <details className="fm-subpanel">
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
              <div>
                <button type="button" className="fm-btn fm-btn-sm" onClick={() => void handleBuildPrefill()}>
                  <Link size={14} /> {t("forms.publish.generatePrefill")}
                </button>
              </div>
              {prefillUrl && (
                <div className="fm-copy-row">
                  <input className="fm-input" readOnly value={prefillUrl} />
                  <button
                    type="button"
                    className="fm-btn fm-btn-sm"
                    onClick={() => handleCopy("prefill", prefillUrl)}
                  >
                    {copiedKey === "prefill" ? <Check size={14} /> : <Copy size={14} />}
                    {copiedKey === "prefill" ? t("forms.action.copied") : t("forms.action.copy")}
                  </button>
                </div>
              )}
            </div>
          </details>

          {message && <div className="fm-banner fm-banner-success" role="status">{message}</div>}
          {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
        </div>

        <div className="fm-dialog-footer">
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
