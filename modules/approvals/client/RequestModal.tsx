import type { ApprovalFormProps } from "@open-workspace/client-core/apps";
import { displayMoney } from "@open-workspace/client-core/localization";
import { useEffect, useId, useMemo, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CircleAlert, ShieldCheck, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  approvalFormFieldsOf,
  normalizeFieldOptions,
  type ApprovalRequestDetail,
  type ApprovalRoutePreview,
  type ApprovalTemplateView,
} from "@open-workspace/core/approvals";
import { approvalsApi } from "./api";
import { savedStarterText, starterSchema } from "@open-workspace/core/approval-starters";
import { FormFieldsInput } from "./FormFieldsInput";
import "./approvals.css";

interface RequestModalProps {
  templates: ApprovalTemplateView[];
  initialTemplateId?: string;
  onOpenTemplates?: () => void;
  onClose: () => void;
  onCreated: (detail: ApprovalRequestDetail) => void;
}

function initialValuesFor(template?: ApprovalTemplateView): Record<string, unknown> {
  if (!template) return {};
  const init: Record<string, unknown> = {};
  for (const field of approvalFormFieldsOf(template.formSchema)) {
    const opts = normalizeFieldOptions(field.options);
    if (field.type === "single_select" && opts?.length) init[field.id] = opts[0].label;
    else if (field.type === "line_items") {
      const cols = field.lineItemColumns ?? field.columns ?? [];
      const row: Record<string, unknown> = {};
      for (const col of cols) row[col.id] = col.type === "number" || col.type === "currency" ? 0 : "";
      init[field.id] = field.lineItemColumns && !field.columns ? { rows: [row], total: 0 } : [row];
    } else if (field.type === "checkbox") init[field.id] = false;
  }
  return init;
}

function OnBehalfOf({ userId, name, template }: { userId?: string; name: string; template: string }) {
  const [before, after = ""] = template.split("\u0000");
  if (!userId) return <>{before}{name}{after}</>;
  return <>{before}<PersonChip id={userId} name={name} size={18} />{after}</>;
}

export function RequestModal(props: RequestModalProps | ApprovalFormProps) {
  const { templates, onClose } = props;
  const host = "onSubmit" in props ? props : undefined;
  const { initialTemplateId, onOpenTemplates } = "onCreated" in props ? props : {};
  const initialTitle = host?.initialTitle ?? "";
  const t = useT();
  const titleId = useId();
  const onBehalfTemplate = t("approvals.onBehalfOf", { name: "\u0000" });
  const published = templates.filter((item) => item.status === "published");
  const [templateId, setTemplateId] = useState(initialTemplateId || published[0]?.id || "");
  const template = published.find((item) => item.id === templateId);

  const locale = useLocale();
  const schema = useMemo(() => template && starterSchema(template.slug, template.formSchema, locale), [template, locale]);
  const [submitted, setSubmitted] = useState(false);
  const [title, setTitle] = useState(initialTitle);
  const [formValues, setFormValues] = useState<Record<string, unknown>>(() => host ? {} : initialValuesFor(template));
  const [copyTo, setCopyTo] = useState<{ id: string; name: string }[]>([]);
  const [preview, setPreview] = useState<ApprovalRoutePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setPreview(null);
    setSubmitted(false);
    setFormValues(host ? {} : initialValuesFor(template));
    setTitle(initialTitle);
    setError("");
  }, [template?.id]);

  // Live pre-submit route preview whenever template or form values change (B.3)
  useEffect(() => {
    if (!templateId) {
      setPreview(null);
      return;
    }
    let live = true;
    setPreviewLoading(true);
    setPreviewError("");
    const timer = setTimeout(() => {
      approvalsApi
        .previewRoute({ templateId, formValues })
        .then((res) => {
          if (live) {
            setPreview(res);
            setPreviewLoading(false);
          }
        })
        .catch((cause) => {
          if (live) {
            setPreview(null);
            setPreviewError(errorText(cause));
            setPreviewLoading(false);
          }
        });
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [templateId, formValues, locale]);

  const fieldErrors = preview?.fieldErrors ?? [];
  const routingErrors = preview?.blockingErrors.filter(message => !fieldErrors.some(issue => issue.message === message)) ?? [];

  async function submit() {
    setSubmitted(true);
    if (busy || !templateId || previewLoading || preview?.templateId !== templateId || preview.blockingErrors.length) return;
    setBusy(true);
    setError("");
    try {
      const input = {
        templateId,
        ...(title.trim() ? { title: title.trim() } : {}),
        formValues,
        copyToUserIds: copyTo.map((p) => p.id),
      };
      if ("onSubmit" in props) await props.onSubmit(input);
      else props.onCreated(await approvalsApi.createRequest(input));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={() => { if (!busy) onClose(); }} className="ap-modal" labelledBy={titleId}>
      <div className="ap-panel-head" data-testid={host?.testIds?.dialog} style={{ marginBottom: 12 }}>
        <h2 id={titleId}>{t("approvals.new.title")}</h2>
        <button type="button" className="ap-icon-btn" disabled={busy} aria-label={t("approvals.action.close")} onClick={onClose}>
          <X size={18} />
        </button>
      </div>

      {published.length === 0 ? (
        <p className="ap-muted">{t(onOpenTemplates ? "approvals.new.noTemplates" : "approvals.new.askAdmin")}</p>
      ) : (
        <div className="ap-modal-grid">
          <div className="ap-form">
            <label className="ap-field">
              <span>{t("approvals.new.template")}</span>
              <SelectControl data-testid={host?.testIds?.template} value={templateId} onChange={(e) => setTemplateId(e.target.value)} disabled={busy}>
                {published.map((item) => (
                  <option key={item.id} value={item.id}>
                    {savedStarterText(item.slug, "name", item.name, locale)}
                  </option>
                ))}
              </SelectControl>
            </label>

            {template?.description && <p className="ap-muted">{savedStarterText(template.slug, "description", template.description, locale)}</p>}

            <label className="ap-field">
              <span>{t("approvals.new.customTitle")}</span>
              <input
                type="text"
                value={title}
                placeholder={t("approvals.new.customTitlePlaceholder")}
                disabled={busy}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            {template && schema && (
              <FormFieldsInput key={template.id} schema={schema} templateSlug={template.slug} values={formValues}
                onChange={setFormValues} disabled={busy} fieldErrors={fieldErrors} submitted={submitted} />
            )}

            {schema && host?.supplement?.({ schema, values: formValues, onChange: setFormValues, disabled: busy })}

            <div className="ap-field">
              <span>{t("approvals.new.copyTo")}</span>
              <PeoplePicker
                label={t("approvals.new.copyTo")}
                placeholder={t("approvals.new.copyToPlaceholder")}
                kinds={["person"]}
                exclude={copyTo.map((p) => p.id)}
                onPick={(entry) => setCopyTo((prev) => (prev.some((p) => p.id === entry.id) ? prev : [...prev, { id: entry.id, name: entry.name }]))}
              />
              {copyTo.length > 0 && (
                <div className="ap-chip-row">
                  {copyTo.map((person) => (
                    <span key={person.id} className="ap-pill" style={{ paddingBlock: 2, paddingInline: "3px 6px" }}>
                      <PersonChip id={person.id} name={person.name} size={20} />
                      <button
                        type="button"
                        aria-label={t("approvals.action.remove")}
                        style={{ padding: 2 }}
                        onClick={() => setCopyTo((prev) => prev.filter((p) => p.id !== person.id))}
                      >
                        <X size={14} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <aside className="ap-section-box ap-section-tonal" aria-live="polite">
            <div className="ap-row" style={{ justifyContent: "space-between" }}>
              <h3 className="ap-btn-inline" style={{ margin: 0 }}>
                <ShieldCheck size={16} />
                {t("approvals.preview.title")}
              </h3>
              {preview && <span className="ap-pill">{t("approvals.versionBadge", { version: preview.templateVersion })}</span>}
            </div>

            {previewLoading && <LoadingBar label={t("approvals.preview.loading")}/>}
            {previewError && (
              <p role="alert" className="ap-error">
                {previewError}
              </p>
            )}

            {preview && (
              <>
                {preview.amount !== undefined && (
                  <p className="ap-muted">
                    {t("approvals.preview.total", {
                      amount: displayMoney(preview.amount, preview.currency ?? "USD"),
                    })}
                  </p>
                )}

                {fieldErrors.length > 0 && <p className="ap-muted">{t("approvals.preview.incomplete")}</p>}
                {routingErrors.length > 0 && (
                  <div role="alert" className="ap-error">
                    {routingErrors.map((msg, i) => (
                      <div key={i} className="ap-btn-inline">
                        <CircleAlert size={14} />
                        <span>{msg}</span>
                      </div>
                    ))}
                  </div>
                )}

                {preview.warnings.length > 0 && (
                  <div className="ap-muted">
                    {preview.warnings.map((msg, i) => (
                      <div key={i}>{msg}</div>
                    ))}
                  </div>
                )}

                <div className="ap-steps">
                  {preview.steps.map((step) => (
                    <div key={`${step.stepOrder}-${step.stepSpecId}`} className="ap-step">
                      <div className="ap-step-head">
                        <strong>
                          {step.stepOrder + 1}. {step.label}
                        </strong>
                        <span className="ap-pill">
                          {step.mode === "all" ? t("approvals.mode.all") : t("approvals.mode.any_one")}
                        </span>
                      </div>
                      {step.skippedReason ? (
                        <small className="ap-muted">{step.skippedReason}</small>
                      ) : (
                        <div className="ap-chip-row">
                          {step.approvers.map((person) => (
                            <span
                              key={person.userId}
                              className={`ap-pill${person.delegatedFromName ? " ap-pill-delegate" : ""}`}
                              style={{ paddingBlock: 2, paddingInline: "3px 10px" }}
                            >
                              <PersonChip id={person.userId} name={person.name} size={20} />
                              {person.roleName ? ` (${person.roleName})` : ""}
                              {person.approvalLimit
                                ? ` · ${displayMoney(person.approvalLimit.amount, person.approvalLimit.currency)}`
                                : ""}
                              {person.delegatedFromName ? (
                                <>{" · "}<OnBehalfOf userId={person.delegatedFromUserId} name={person.delegatedFromName} template={onBehalfTemplate} /></>
                              ) : null}
                            </span>
                          ))}
                        </div>
                      )}
                      {step.autoPassCandidate && (
                        <small className="ap-muted">{t("approvals.preview.autoPassHint")}</small>
                      )}
                    </div>
                  ))}
                </div>

                {preview.copyTo.length > 0 && (
                  <div>
                    <small className="ap-muted">{t("approvals.preview.copyToList")}</small>
                    <div className="ap-chip-row" style={{ marginTop: 4 }}>
                      {preview.copyTo.map((c) => (
                        <span key={c.userId} className="ap-pill" style={{ paddingBlock: 2, paddingInline: "3px 10px" }}>
                          <PersonChip id={c.userId} name={c.name} size={20} />
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </aside>
        </div>
      )}

      {error && (
        <p role="alert" className="ap-error">
          {error}
        </p>
      )}

      <footer className="ap-modal-footer">
        <button type="button" onClick={onClose} disabled={busy}>
          {t(published.length || onOpenTemplates ? "approvals.action.cancel" : "approvals.action.close")}
        </button>
        {published.length ? (
          <button
            type="button"
            className="ap-primary"
            disabled={busy || !templateId || previewLoading || !preview || routingErrors.length > 0}
            data-testid={host?.testIds?.submit}
            onClick={submit}
          >
            {t("approvals.action.submit")}
          </button>
        ) : onOpenTemplates && (
          <button type="button" className="ap-primary" onClick={onOpenTemplates}>
            {t("approvals.new.openTemplates")}
          </button>
        )}
      </footer>
    </Modal>
  );
}
