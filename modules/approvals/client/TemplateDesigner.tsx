import { useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Archive, Check, Plus, RefreshCw, Trash2 } from "@open-workspace/client-core/ui/icons";
import {
  APPROVAL_TIMEOUT_DEFAULT_SOURCE,
  defaultSpecialCases,
  type ApprovalChainNode,
  type ApprovalConditionOp,
  type ApprovalFieldType,
  type ApprovalFormField,
  type ApprovalFormSchema,
  type ApprovalSpecialCasesConfig,
  type ApprovalStarterTemplate,
  type ApprovalStepSpec,
  type ApprovalTargetSpec,
  type ApprovalTemplateVersionView,
  type ApprovalTemplateView,
  type DepartmentRouteOverride,
} from "@open-workspace/core/approvals";
import { approvalsApi, type DepartmentOption, type OrgRoleOption } from "./api";

interface TemplateDesignerProps {
  templates: ApprovalTemplateView[];
  starters: ApprovalStarterTemplate[];
  canManage: boolean;
  onRefresh: () => void;
  onStartRequest: (templateId: string) => void;
}

const FIELD_TYPES: ApprovalFieldType[] = [
  "short_text",
  "paragraph",
  "number",
  "currency",
  "date",
  "single_select",
  "checkbox",
  "line_items",
];

function createEmptyDraft() {
  return {
    id: "" as string,
    name: "",
    slug: "",
    category: "general",
    description: "",
    scopeDepartmentId: "",
    formSchema: {
      defaultCurrency: "USD",
      amountFieldId: "",
      fields: [
        { id: "title", label: "Title", type: "short_text", required: true },
        { id: "amount", label: "Amount", type: "currency" },
        { id: "reason", label: "Details", type: "paragraph" },
      ],
    } as ApprovalFormSchema,
    nodes: [
      { id: "step-1", kind: "step", label: "Manager review", mode: "any_one", target: { kind: "manager", level: 1 } },
    ] as ApprovalChainNode[],
    specialCases: defaultSpecialCases(),
    departmentOverrides: [] as DepartmentRouteOverride[],
    reportingBaseFileId: "",
    reportingBaseTableId: "",
  };
}

export function TemplateDesigner({ templates, starters, canManage, onRefresh, onStartRequest }: TemplateDesignerProps) {
  const t = useT();
  const locale = useLocale();
  const isZh = locale.toLowerCase().startsWith("zh");

  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [roles, setRoles] = useState<OrgRoleOption[]>([]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(createEmptyDraft);
  const [versions, setVersions] = useState<ApprovalTemplateVersionView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    void Promise.all([approvalsApi.listDepartments(), approvalsApi.listOrgRoles()]).then(([d, r]) => {
      setDepartments(d.departments ?? []);
      setRoles(r.roles ?? []);
    });
  }, []);

  async function openEdit(template: ApprovalTemplateView) {
    setError("");
    setNotice("");
    setDraft({
      id: template.id,
      name: template.name,
      slug: template.slug,
      category: template.category,
      description: template.description,
      scopeDepartmentId: template.scopeDepartmentId ?? "",
      formSchema: structuredClone(template.formSchema),
      nodes: structuredClone(template.chainSpec.nodes),
      specialCases: structuredClone(template.specialCases),
      departmentOverrides: structuredClone(template.departmentOverrides),
      reportingBaseFileId: template.reportingBaseFileId ?? "",
      reportingBaseTableId: template.reportingBaseTableId ?? "",
    });
    setEditing(true);
    try {
      const full = await approvalsApi.getTemplate(template.id);
      setVersions(full.versions);
    } catch {
      setVersions([]);
    }
  }

  function openNew() {
    setError("");
    setNotice("");
    setDraft(createEmptyDraft());
    setVersions([]);
    setEditing(true);
  }

  async function installStarter(starter: ApprovalStarterTemplate, publishNow: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const created = await approvalsApi.createTemplate({
        name: isZh ? starter.nameZh : starter.name,
        description: isZh ? starter.descriptionZh : starter.description,
        category: starter.category,
        formSchema: starter.formSchema,
        chainSpec: starter.chainSpec,
        specialCases: starter.specialCases,
        publish: publishNow,
      });
      onRefresh();
      setNotice(publishNow ? t("approvals.templates.publishedNotice") : t("approvals.templates.savedNotice"));
      if (!publishNow) await openEdit(created);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function saveTemplate(publish: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload = {
        name: draft.name.trim(),
        description: draft.description.trim(),
        category: draft.category.trim() || "general",
        formSchema: draft.formSchema,
        chainSpec: { nodes: draft.nodes },
        specialCases: draft.specialCases,
        timeoutConfig: draft.specialCases.timeouts,
        departmentOverrides: draft.departmentOverrides,
        reportingBaseFileId: draft.reportingBaseFileId.trim() || null,
        reportingBaseTableId: draft.reportingBaseTableId.trim() || null,
        publish,
      };
      if (draft.id) {
        const updated = await approvalsApi.updateTemplate({ id: draft.id, ...payload });
        const full = await approvalsApi.getTemplate(updated.id);
        setVersions(full.versions);
      } else {
        const created = await approvalsApi.createTemplate({
          ...payload,
          ...(draft.slug.trim() ? { slug: draft.slug.trim() } : {}),
          scopeDepartmentId: draft.scopeDepartmentId || null,
        });
        setDraft((prev) => ({ ...prev, id: created.id, slug: created.slug }));
        const full = await approvalsApi.getTemplate(created.id);
        setVersions(full.versions);
      }
      setNotice(publish ? t("approvals.templates.publishedNotice") : t("approvals.templates.savedNotice"));
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function publishExisting(id: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approvalsApi.publishTemplate(id);
      setNotice(t("approvals.templates.publishedNotice"));
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function archiveExisting(id: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approvalsApi.archiveTemplate(id);
      setNotice(t("approvals.templates.archivedNotice"));
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function syncReporting() {
    if (!draft.id || !draft.reportingBaseFileId.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await approvalsApi.syncReporting({
        templateId: draft.id,
        baseFileId: draft.reportingBaseFileId.trim(),
        ...(draft.reportingBaseTableId.trim() ? { tableId: draft.reportingBaseTableId.trim() } : {}),
      });
      setDraft((prev) => ({ ...prev, reportingBaseTableId: res.tableId }));
      setNotice(t("approvals.templates.syncedNotice", { count: res.syncedCount }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  function addField() {
    const nextIdx = draft.formSchema.fields.length + 1;
    const field: ApprovalFormField = { id: `field_${nextIdx}`, label: `Field ${nextIdx}`, type: "short_text" };
    setDraft((prev) => ({ ...prev, formSchema: { ...prev.formSchema, fields: [...prev.formSchema.fields, field] } }));
  }

  function updateField(idx: number, patch: Partial<ApprovalFormField>) {
    setDraft((prev) => ({
      ...prev,
      formSchema: {
        ...prev.formSchema,
        fields: prev.formSchema.fields.map((f, i) => (i === idx ? { ...f, ...patch } : f)),
      },
    }));
  }

  function removeField(idx: number) {
    setDraft((prev) => ({
      ...prev,
      formSchema: { ...prev.formSchema, fields: prev.formSchema.fields.filter((_, i) => i !== idx) },
    }));
  }

  function addStepNode() {
    const step: ApprovalStepSpec = {
      id: `step-${Date.now()}`,
      kind: "step",
      label: "Review step",
      mode: "any_one",
      target: { kind: "manager", level: 1 },
    };
    setDraft((prev) => ({ ...prev, nodes: [...prev.nodes, step] }));
  }

  function addBranchNode() {
    const node: ApprovalChainNode = {
      id: `branch-${Date.now()}`,
      kind: "branch",
      label: "Conditional rule",
      branches: [
        {
          id: `cond-${Date.now()}`,
          label: "Condition branch",
          when: { kind: "leaf", field: draft.formSchema.amountFieldId || "amount", op: "gt", value: 10000 },
          steps: [
            {
              id: `bstep-${Date.now()}`,
              kind: "step",
              label: "Escalated approval",
              mode: "any_one",
              target: {
                kind: "manager_chain",
                stopRule: { kind: "until_approval_limit", source: "manager_chain", currency: draft.formSchema.defaultCurrency || "USD" },
              },
            },
          ],
        },
      ],
      defaultSteps: [],
    };
    setDraft((prev) => ({ ...prev, nodes: [...prev.nodes, node] }));
  }

  function updateTarget(idx: number, target: ApprovalTargetSpec) {
    setDraft((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n, i) => (i === idx && n.kind === "step" ? { ...n, target } : n)),
    }));
  }

  function updateSpecialCases(patch: Partial<ApprovalSpecialCasesConfig>) {
    setDraft((prev) => ({ ...prev, specialCases: { ...prev.specialCases, ...patch } }));
  }

  return (
    <div className="ap-form" style={{ gap: 18 }}>
      <div className="ap-panel-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>{t("approvals.templates.heading")}</h1>
          <p className="ap-muted">{t("approvals.templates.subtitle")}</p>
        </div>
        {canManage && !editing && (
          <button type="button" className="ap-primary ap-btn-inline" onClick={openNew}>
            <Plus size={16} />
            {t("approvals.templates.create")}
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="ap-error">
          {error}
        </p>
      )}
      {notice && <p className="ap-notice">{notice}</p>}

      {editing ? (
        <div className="ap-form" style={{ gap: 16 }}>
          <div className="ap-designer-section">
            <h3>{t("approvals.designer.basics")}</h3>
            <div className="ap-row">
              <label className="ap-field" style={{ flex: 2 }}>
                <span>{t("approvals.designer.name")}</span>
                <input type="text" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.category")}</span>
                <input type="text" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.scopeDepartment")}</span>
                <select
                  value={draft.scopeDepartmentId}
                  disabled={Boolean(draft.id)}
                  onChange={(e) => setDraft({ ...draft, scopeDepartmentId: e.target.value })}
                >
                  <option value="">{t("approvals.designer.orgWide")}</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.displayPath ?? d.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="ap-field">
              <span>{t("approvals.designer.description")}</span>
              <textarea value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
          </div>

          <div className="ap-designer-section">
            <div className="ap-row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>{t("approvals.designer.formFields")}</h3>
              <button type="button" className="ap-secondary ap-btn-inline" onClick={addField}>
                <Plus size={14} />
                {t("approvals.designer.addField")}
              </button>
            </div>
            <div className="ap-row">
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.amountField")}</span>
                <select
                  value={draft.formSchema.amountFieldId ?? ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      formSchema: { ...draft.formSchema, amountFieldId: e.target.value || undefined },
                    })
                  }
                >
                  <option value="">{t("approvals.designer.none")}</option>
                  {draft.formSchema.fields.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label} ({f.id})
                    </option>
                  ))}
                </select>
              </label>
              <label className="ap-field" style={{ width: 140 }}>
                <span>{t("approvals.delegation.currency")}</span>
                <input
                  type="text"
                  value={draft.formSchema.defaultCurrency ?? "USD"}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      formSchema: { ...draft.formSchema, defaultCurrency: e.target.value },
                    })
                  }
                />
              </label>
            </div>
            {draft.formSchema.fields.map((field, idx) => (
              <div key={idx} className="ap-row" style={{ padding: 8, background: "var(--ow-color-surface-tonal)", borderRadius: 8 }}>
                <label className="ap-field" style={{ flex: 1 }}>
                  <span>{t("approvals.designer.fieldId")}</span>
                  <input type="text" value={field.id} onChange={(e) => updateField(idx, { id: e.target.value })} />
                </label>
                <label className="ap-field" style={{ flex: 1.5 }}>
                  <span>{t("approvals.designer.fieldLabel")}</span>
                  <input type="text" value={field.label} onChange={(e) => updateField(idx, { label: e.target.value })} />
                </label>
                <label className="ap-field" style={{ flex: 1 }}>
                  <span>{t("approvals.designer.fieldType")}</span>
                  <select value={field.type} onChange={(e) => updateField(idx, { type: e.target.value as ApprovalFieldType })}>
                    {FIELD_TYPES.map((ft) => (
                      <option key={ft} value={ft}>
                        {ft}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ap-check">
                  <input
                    type="checkbox"
                    checked={Boolean(field.required)}
                    onChange={(e) => updateField(idx, { required: e.target.checked })}
                  />
                  <span>{t("approvals.designer.required")}</span>
                </label>
                <button type="button" aria-label={t("approvals.action.remove")} onClick={() => removeField(idx)}>
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>

          <div className="ap-designer-section">
            <div className="ap-row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>{t("approvals.designer.chainHeading")}</h3>
              <div className="ap-row">
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addStepNode}>
                  <Plus size={14} />
                  {t("approvals.designer.addStep")}
                </button>
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addBranchNode}>
                  <Plus size={14} />
                  {t("approvals.designer.addBranch")}
                </button>
              </div>
            </div>

            {draft.nodes.map((node, idx) =>
              node.kind === "step" ? (
                <div key={node.id} className="ap-step">
                  <div className="ap-row">
                    <label className="ap-field" style={{ flex: 1.5 }}>
                      <span>{t("approvals.detail.stepLabel")}</span>
                      <input
                        type="text"
                        value={node.label}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            nodes: prev.nodes.map((n, i) => (i === idx && n.kind === "step" ? { ...n, label: e.target.value } : n)),
                          }))
                        }
                      />
                    </label>
                    <label className="ap-field" style={{ flex: 1 }}>
                      <span>{t("approvals.designer.stepMode")}</span>
                      <select
                        value={node.mode}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            nodes: prev.nodes.map((n, i) =>
                              i === idx && n.kind === "step" ? { ...n, mode: e.target.value as "any_one" | "all" } : n,
                            ),
                          }))
                        }
                      >
                        <option value="any_one">{t("approvals.mode.any_one")}</option>
                        <option value="all">{t("approvals.mode.all")}</option>
                      </select>
                    </label>
                    <label className="ap-field" style={{ flex: 1.2 }}>
                      <span>{t("approvals.designer.targetKind")}</span>
                      <select
                        value={node.target.kind}
                        onChange={(e) => {
                          const kind = e.target.value as ApprovalTargetSpec["kind"];
                          if (kind === "manager") updateTarget(idx, { kind: "manager", level: 1 });
                          else if (kind === "manager_chain")
                            updateTarget(idx, {
                              kind: "manager_chain",
                              stopRule: { kind: "until_approval_limit", source: "manager_chain", currency: draft.formSchema.defaultCurrency || "USD" },
                            });
                          else if (kind === "department_head") updateTarget(idx, { kind: "department_head" });
                          else if (kind === "role") updateTarget(idx, { kind: "role", roleId: roles[0]?.id ?? "finance-head" });
                          else if (kind === "template_admins") updateTarget(idx, { kind: "template_admins" });
                          else updateTarget(idx, { kind: "users", userIds: [] });
                        }}
                      >
                        <option value="manager">{t("approvals.target.manager")}</option>
                        <option value="manager_chain">{t("approvals.target.manager_chain")}</option>
                        <option value="department_head">{t("approvals.target.department_head")}</option>
                        <option value="role">{t("approvals.target.role")}</option>
                        <option value="template_admins">{t("approvals.target.template_admins")}</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      aria-label={t("approvals.action.remove")}
                      onClick={() => setDraft((prev) => ({ ...prev, nodes: prev.nodes.filter((_, i) => i !== idx) }))}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>

                  {node.target.kind === "manager_chain" && (
                    <div className="ap-row">
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.stopRule")}</span>
                        <select
                          value={node.target.stopRule.kind}
                          onChange={(e) => {
                            const kind = e.target.value;
                            if (kind === "levels") updateTarget(idx, { kind: "manager_chain", stopRule: { kind: "levels", maxLevels: 2 } });
                            else if (kind === "until_title_or_role")
                              updateTarget(idx, { kind: "manager_chain", stopRule: { kind: "until_title_or_role", title: "Director" } });
                            else if (kind === "until_department_level")
                              updateTarget(idx, { kind: "manager_chain", stopRule: { kind: "until_department_level", targetDepth: 1 } });
                            else
                              updateTarget(idx, {
                                kind: "manager_chain",
                                stopRule: { kind: "until_approval_limit", source: "manager_chain", currency: draft.formSchema.defaultCurrency || "USD" },
                              });
                          }}
                        >
                          <option value="levels">{t("approvals.stopRule.levels")}</option>
                          <option value="until_title_or_role">{t("approvals.stopRule.until_title_or_role")}</option>
                          <option value="until_department_level">{t("approvals.stopRule.until_department_level")}</option>
                          <option value="until_approval_limit">{t("approvals.stopRule.until_approval_limit")}</option>
                        </select>
                      </label>
                      {node.target.stopRule.kind === "levels" && (
                        <label className="ap-field" style={{ width: 120 }}>
                          <span>{t("approvals.designer.maxLevels")}</span>
                          <input
                            type="number"
                            min={1}
                            max={10}
                            value={node.target.stopRule.maxLevels}
                            onChange={(e) =>
                              updateTarget(idx, {
                                kind: "manager_chain",
                                stopRule: { kind: "levels", maxLevels: Math.max(1, Number(e.target.value) || 1) },
                              })
                            }
                          />
                        </label>
                      )}
                    </div>
                  )}

                  {node.target.kind === "role" && (
                    <label className="ap-field">
                      <span>{t("approvals.designer.orgRole")}</span>
                      <select
                        value={node.target.roleId}
                        onChange={(e) => updateTarget(idx, { kind: "role", roleId: e.target.value })}
                      >
                        {roles.length === 0 && <option value={node.target.roleId}>{node.target.roleId}</option>}
                        {roles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                            {r.attributes?.approvalLimit
                              ? ` (${r.attributes.approvalLimit.currency} ${r.attributes.approvalLimit.amount.toLocaleString()})`
                              : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              ) : (
                <div key={node.id} className="ap-step">
                  <div className="ap-row" style={{ justifyContent: "space-between" }}>
                    <strong>{node.label ?? t("approvals.designer.branchTitle")}</strong>
                    <button
                      type="button"
                      aria-label={t("approvals.action.remove")}
                      onClick={() => setDraft((prev) => ({ ...prev, nodes: prev.nodes.filter((_, i) => i !== idx) }))}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  {node.branches[0] && node.branches[0].when.kind === "leaf" && (
                    <div className="ap-row">
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.condField")}</span>
                        <input
                          type="text"
                          value={node.branches[0].when.field}
                          onChange={(e) => {
                            const field = e.target.value;
                            setDraft((prev) => ({
                              ...prev,
                              nodes: prev.nodes.map((n, i) =>
                                i === idx && n.kind === "branch" && n.branches[0]?.when.kind === "leaf"
                                  ? {
                                      ...n,
                                      branches: [
                                        { ...n.branches[0], when: { ...n.branches[0].when, field } },
                                        ...n.branches.slice(1),
                                      ],
                                    }
                                  : n,
                              ),
                            }));
                          }}
                        />
                      </label>
                      <label className="ap-field" style={{ width: 100 }}>
                        <span>{t("approvals.designer.condOp")}</span>
                        <select
                          value={node.branches[0].when.op}
                          onChange={(e) => {
                            const op = e.target.value as ApprovalConditionOp;
                            setDraft((prev) => ({
                              ...prev,
                              nodes: prev.nodes.map((n, i) =>
                                i === idx && n.kind === "branch" && n.branches[0]?.when.kind === "leaf"
                                  ? {
                                      ...n,
                                      branches: [
                                        { ...n.branches[0], when: { ...n.branches[0].when, op } },
                                        ...n.branches.slice(1),
                                      ],
                                    }
                                  : n,
                              ),
                            }));
                          }}
                        >
                          <option value="gt">&gt;</option>
                          <option value="gte">&gt;=</option>
                          <option value="eq">=</option>
                          <option value="lt">&lt;</option>
                          <option value="lte">&lt;=</option>
                        </select>
                      </label>
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.condValue")}</span>
                        <input
                          type="text"
                          value={String(node.branches[0].when.value ?? "")}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const parsed = raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
                            setDraft((prev) => ({
                              ...prev,
                              nodes: prev.nodes.map((n, i) =>
                                i === idx && n.kind === "branch" && n.branches[0]?.when.kind === "leaf"
                                  ? {
                                      ...n,
                                      branches: [
                                        { ...n.branches[0], when: { ...n.branches[0].when, value: parsed } },
                                        ...n.branches.slice(1),
                                      ],
                                    }
                                  : n,
                              ),
                            }));
                          }}
                        />
                      </label>
                    </div>
                  )}
                </div>
              ),
            )}
          </div>

          {/* All 6 Special Cases (B.3a) */}
          <div className="ap-designer-section">
            <h3>{t("approvals.designer.specialCasesHeading")}</h3>
            <div className="ap-row">
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.special.approverIsSubmitter")}</span>
                <select
                  value={draft.specialCases.approverIsSubmitter}
                  onChange={(e) =>
                    updateSpecialCases({ approverIsSubmitter: e.target.value as "skip" | "escalate_next_level" })
                  }
                >
                  <option value="escalate_next_level">{t("approvals.special.escalateNext")}</option>
                  <option value="skip">{t("approvals.special.skip")}</option>
                </select>
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.special.duplicateApprover")}</span>
                <select
                  value={draft.specialCases.duplicateApprover}
                  onChange={(e) =>
                    updateSpecialCases({ duplicateApprover: e.target.value as "auto_pass" | "require_each" })
                  }
                >
                  <option value="auto_pass">{t("approvals.special.autoPass")}</option>
                  <option value="require_each">{t("approvals.special.requireEach")}</option>
                </select>
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.special.noApproverFound")}</span>
                <select
                  value={draft.specialCases.noApproverFound}
                  onChange={(e) =>
                    updateSpecialCases({
                      noApproverFound: e.target.value as "escalate_department_tree" | "route_to_template_admins" | "stop_with_reason",
                    })
                  }
                >
                  <option value="escalate_department_tree">{t("approvals.special.escalateDeptTree")}</option>
                  <option value="route_to_template_admins">{t("approvals.special.routeTemplateAdmins")}</option>
                  <option value="stop_with_reason">{t("approvals.special.stopWithReason")}</option>
                </select>
              </label>
            </div>

            <div className="ap-row">
              <label className="ap-field" style={{ width: 160 }}>
                <span>{t("approvals.special.remindHours")}</span>
                <input
                  type="number"
                  min={1}
                  value={draft.specialCases.timeouts.remindAfterHours}
                  onChange={(e) =>
                    updateSpecialCases({
                      timeouts: { ...draft.specialCases.timeouts, remindAfterHours: Math.max(1, Number(e.target.value) || 24) },
                    })
                  }
                />
              </label>
              <label className="ap-field" style={{ width: 160 }}>
                <span>{t("approvals.special.escalateHours")}</span>
                <input
                  type="number"
                  min={1}
                  value={draft.specialCases.timeouts.escalateAfterHours}
                  onChange={(e) =>
                    updateSpecialCases({
                      timeouts: { ...draft.specialCases.timeouts, escalateAfterHours: Math.max(1, Number(e.target.value) || 72) },
                    })
                  }
                />
              </label>
              <label className="ap-check">
                <input
                  type="checkbox"
                  checked={draft.specialCases.awayDelegate.enabled}
                  onChange={(e) =>
                    updateSpecialCases({ awayDelegate: { ...draft.specialCases.awayDelegate, enabled: e.target.checked } })
                  }
                />
                <span>{t("approvals.special.awayDelegate")}</span>
              </label>
              <label className="ap-check">
                <input
                  type="checkbox"
                  checked={draft.specialCases.separationOfDuties.enforceRoleConflicts}
                  onChange={(e) =>
                    updateSpecialCases({
                      separationOfDuties: { ...draft.specialCases.separationOfDuties, enforceRoleConflicts: e.target.checked },
                    })
                  }
                />
                <span>{t("approvals.special.enforceSod")}</span>
              </label>
            </div>
            <small className="ap-muted">{APPROVAL_TIMEOUT_DEFAULT_SOURCE}</small>
          </div>

          {/* Read-only Smart Table Reporting Sync (B.4) */}
          <div className="ap-designer-section">
            <h3>{t("approvals.designer.reportingHeading")}</h3>
            <p className="ap-muted">{t("approvals.designer.reportingHelp")}</p>
            <div className="ap-row">
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.reportingFileId")}</span>
                <input
                  type="text"
                  value={draft.reportingBaseFileId}
                  onChange={(e) => setDraft({ ...draft, reportingBaseFileId: e.target.value })}
                />
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.reportingTableId")}</span>
                <input
                  type="text"
                  value={draft.reportingBaseTableId}
                  onChange={(e) => setDraft({ ...draft, reportingBaseTableId: e.target.value })}
                />
              </label>
              {draft.id && (
                <button
                  type="button"
                  className="ap-secondary ap-btn-inline"
                  disabled={busy || !draft.reportingBaseFileId.trim()}
                  onClick={syncReporting}
                >
                  <RefreshCw size={14} />
                  {t("approvals.designer.syncNow")}
                </button>
              )}
            </div>
          </div>

          {versions.length > 0 && (
            <div className="ap-designer-section">
              <h3>{t("approvals.designer.versionsHeading")}</h3>
              <div className="ap-chip-row">
                {versions.map((v) => (
                  <span key={v.id} className="ap-pill">
                    {t("approvals.versionBadge", { version: v.versionNumber })} · {v.name}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="ap-row">
            <button type="button" className="ap-primary ap-btn-inline" disabled={busy || !draft.name.trim()} onClick={() => saveTemplate(true)}>
              <Check size={16} />
              {t("approvals.action.savePublish")}
            </button>
            <button type="button" className="ap-secondary" disabled={busy || !draft.name.trim()} onClick={() => saveTemplate(false)}>
              {t("approvals.action.saveDraft")}
            </button>
            <button type="button" onClick={() => setEditing(false)}>
              {t("approvals.action.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Published & Draft Templates List */}
          <section className="ap-form">
            <h2>{t("approvals.templates.yourTemplates")}</h2>
            {templates.length === 0 ? (
              <p className="ap-muted">{t("approvals.templates.empty")}</p>
            ) : (
              <div className="ap-list">
                {templates.map((tpl) => (
                  <div key={tpl.id} className="ap-card">
                    <div className="ap-card-top">
                      <div className="ap-row">
                        <strong>{tpl.name}</strong>
                        <span className={`ap-pill ap-pill-status-${tpl.status}`}>{t(`approvals.status.${tpl.status}`)}</span>
                        {tpl.activeVersion > 0 && (
                          <span className="ap-pill">{t("approvals.versionBadge", { version: tpl.activeVersion })}</span>
                        )}
                      </div>
                      <div className="ap-card-actions">
                        {tpl.status === "published" && (
                          <button type="button" className="ap-primary" onClick={() => onStartRequest(tpl.id)}>
                            {t("approvals.action.startRequest")}
                          </button>
                        )}
                        {canManage && (
                          <>
                            <button type="button" className="ap-secondary" disabled={busy} onClick={() => openEdit(tpl)}>
                              {t("approvals.action.edit")}
                            </button>
                            {tpl.status === "draft" && (
                              <button type="button" className="ap-secondary" disabled={busy} onClick={() => publishExisting(tpl.id)}>
                                {t("approvals.action.publish")}
                              </button>
                            )}
                            {tpl.status !== "archived" && (
                              <button type="button" className="ap-secondary ap-btn-inline" disabled={busy} onClick={() => archiveExisting(tpl.id)}>
                                <Archive size={14} />
                                {t("approvals.action.archive")}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                    {tpl.description && <p className="ap-muted">{tpl.description}</p>}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 5 Built-in Discover Starter Templates (B.3) */}
          <section className="ap-form">
            <h2>{t("approvals.templates.startersHeading")}</h2>
            <div className="ap-starters">
              {starters.map((starter) => (
                <article key={starter.slug} className="ap-starter">
                  <div>
                    <div className="ap-row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                      <strong>{isZh ? starter.nameZh : starter.name}</strong>
                      <span className="ap-pill">{starter.category}</span>
                    </div>
                    <p className="ap-muted">{isZh ? starter.descriptionZh : starter.description}</p>
                  </div>
                  {canManage && (
                    <div className="ap-row">
                      <button
                        type="button"
                        className="ap-primary"
                        disabled={busy}
                        onClick={() => installStarter(starter, true)}
                      >
                        {t("approvals.templates.usePublish")}
                      </button>
                      <button
                        type="button"
                        className="ap-secondary"
                        disabled={busy}
                        onClick={() => installStarter(starter, false)}
                      >
                        {t("approvals.templates.customize")}
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
