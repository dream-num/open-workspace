import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { displayMoney } from "@open-workspace/client-core/localization";
import { useEffect, useMemo, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Archive, Check, GitBranch, Layers, Plus, RefreshCw, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  APPROVAL_TIMEOUT_DEFAULT_SOURCE,
  approvalFormFieldsOf,
  defaultSpecialCases,
  formQuestionTypes,
  normalizeFieldOptions,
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
  type FormBranchTarget,
  type FormChoiceOption,
  type FormSection,
} from "@open-workspace/core/approvals";
import { savedStarterText, starterChoice, starterText } from "@open-workspace/core/approval-starters";
import { localizeStarter } from "./starters";
import { approvalsApi, type DepartmentOption, type OrgRoleOption } from "./api";

interface TemplateDesignerProps {
  templates: ApprovalTemplateView[];
  starters: ApprovalStarterTemplate[];
  canManage: boolean;
  initialStarterSlug?: string;
  initialEditId?: string;
  onRefresh: () => void;
  onStartRequest: (templateId: string) => void;
}

const FIELD_TYPES: readonly ApprovalFieldType[] = formQuestionTypes;

function ApproverPicker({ ids, onChange }: { ids: string[]; onChange: (ids: string[]) => void }) {
  const t = useT();
  return <div className="ap-field">
    <PeoplePicker label={t("approvals.target.users")} kinds={["person"]} exclude={ids}
      onPick={person => { if (!ids.includes(person.id)) onChange([...ids, person.id]); }}/>
    {ids.length === 0 ? <p className="ap-muted">{t("approvals.designer.chooseUser")}</p>
      : <div className="ap-chip-row">{ids.map(id => <span className="ap-pill" key={id}>
          <PersonChip id={id} size={20}/>
          <IconButton icon={Trash2} size="sm" label={t("approvals.action.remove")} onClick={() => onChange(ids.filter(user => user !== id))}/>
        </span>)}</div>}
  </div>;
}

function encodeBranch(target?: FormBranchTarget): string {
  if (!target || target.kind === "continue") return "continue";
  if (target.kind === "submit") return "submit";
  return `goto:${target.sectionId}`;
}

function decodeBranch(val: string): FormBranchTarget {
  if (val === "submit") return { kind: "submit" };
  if (val.startsWith("goto:")) return { kind: "goto", sectionId: val.slice(5) };
  return { kind: "continue" };
}

function createEmptyDraft(t: ReturnType<typeof useT>) {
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
        { id: "title", label: t("approvals.draft.title"), type: "short_text", required: true },
        { id: "amount", label: t("approvals.draft.amount"), type: "currency" },
        { id: "reason", label: t("approvals.draft.details"), type: "paragraph" },
      ],
    } as ApprovalFormSchema,
    nodes: [
      { id: "step-1", kind: "step", label: t("approvals.draft.manager"), mode: "any_one", target: { kind: "manager", level: 1 } },
    ] as ApprovalChainNode[],
    specialCases: defaultSpecialCases(),
    departmentOverrides: [] as DepartmentRouteOverride[],
    reportingBaseFileId: "",
    reportingBaseTableId: "",
  };
}

const categories = ["general", "finance", "hr", "travel", "procurement", "legal"];

export function TemplateDesigner({ templates, starters: originals, canManage, initialStarterSlug, initialEditId, onRefresh, onStartRequest }: TemplateDesignerProps) {
  const t = useT();
  const locale = useLocale();
  const starters = useMemo(() => originals.map((item) => localizeStarter(item, locale)), [originals, locale]);

  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [roles, setRoles] = useState<OrgRoleOption[]>([]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => createEmptyDraft(t));
  const [versions, setVersions] = useState<ApprovalTemplateVersionView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [openedStarter, setOpenedStarter] = useState("");

  useEffect(() => {
    void approvalsApi.listGroups().then(items => setGroups(items.filter(item => !item.policyOnly)));
    void Promise.all([approvalsApi.listDepartments(), approvalsApi.listOrgRoles()]).then(([d, r]) => {
      setDepartments(d.departments ?? []);
      setRoles(r.roles ?? []);
    });
  }, []);

  useEffect(() => {
    if (!initialStarterSlug || !canManage || openedStarter === initialStarterSlug) return;
    const starter = starters.find((s) => s.slug === initialStarterSlug);
    if (!starter) return;
    setOpenedStarter(initialStarterSlug);
    setError("");
    setNotice("");
    setDraft({
      id: "",
      name: starter.name,
      slug: "",
      category: starter.category,
      description: starter.description,
      scopeDepartmentId: "",
      formSchema: structuredClone(starter.formSchema),
      nodes: structuredClone(starter.chainSpec.nodes),
      specialCases: structuredClone(starter.specialCases),
      departmentOverrides: [],
      reportingBaseFileId: "",
      reportingBaseTableId: "",
    });
    setVersions([]);
    setEditing(true);
  }, [initialStarterSlug, canManage, starters, openedStarter]);

  useEffect(() => {
    if (!initialEditId || initialStarterSlug || !templates.length) return;
    const target = templates.find(template => template.id === initialEditId && template.canEdit);
    if (target) void openEdit(target);
    window.history.replaceState(null, "", "#/approvals/templates");
    window.dispatchEvent(new Event("hashchange"));
  }, [initialEditId, templates, initialStarterSlug]);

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
    setDraft(createEmptyDraft(t));
    setVersions([]);
    setEditing(true);
  }

  async function installStarter(starter: ApprovalStarterTemplate, publishNow: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const created = await approvalsApi.createTemplate({
        name: starter.name,
        description: starter.description,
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

  const needsApprovers = draft.nodes.some(node => node.kind === "step" && node.target.kind === "users" && !node.target.userIds.length);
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

  function addSection() {
    setDraft((prev) => {
      const existing: FormSection[] = prev.formSchema.sections?.length
        ? prev.formSchema.sections
        : [{ id: "sec-1", title: t("approvals.designer.sectionDefault", { num: "1" }), order: 0, nextAction: { kind: "continue" } }];
      const newSec: FormSection = {
        id: `sec-${existing.length + 1}-${Date.now().toString(36).slice(-4)}`,
        title: t("approvals.designer.sectionDefault", { num: String(existing.length + 1) }),
        order: existing.length,
        nextAction: { kind: "submit" },
      };
      const updatedSections = existing.map((s, i) =>
        i === existing.length - 1 && s.nextAction.kind === "submit"
          ? { ...s, nextAction: { kind: "continue" as const } }
          : s,
      );
      const updatedFields = approvalFormFieldsOf(prev.formSchema).map((f) =>
        f.sectionId ? f : { ...f, sectionId: updatedSections[0].id },
      );
      return {
        ...prev,
        formSchema: {
          ...prev.formSchema,
          sections: [...updatedSections, newSec],
          fields: updatedFields,
        },
      };
    });
  }

  function updateSection(sectionId: string, patch: Partial<FormSection>) {
    setDraft((prev) => ({
      ...prev,
      formSchema: {
        ...prev.formSchema,
        sections: (prev.formSchema.sections ?? []).map((s) => (s.id === sectionId ? { ...s, ...patch } : s)),
      },
    }));
  }

  function removeSection(sectionId: string) {
    setDraft((prev) => {
      const list = prev.formSchema.sections ?? [];
      if (list.length <= 1) return prev;
      const remaining = list.filter((s) => s.id !== sectionId).map((s, i) => ({ ...s, order: i }));
      const fallbackId = remaining[0].id;
      return {
        ...prev,
        formSchema: {
          ...prev.formSchema,
          sections: remaining,
          fields: prev.formSchema.fields.map((f) => (f.sectionId === sectionId ? { ...f, sectionId: fallbackId } : f)),
        },
      };
    });
  }

  function addField() {
    const nextIdx = draft.formSchema.fields.length + 1;
    const defaultSec = draft.formSchema.sections?.[0]?.id;
    const field: ApprovalFormField = {
      id: `field_${nextIdx}`,
      label: t("approvals.draft.field", { index: nextIdx }),
      type: "short_answer",
      ...(defaultSec ? { sectionId: defaultSec } : {}),
    };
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

  function changeFieldType(idx: number, field: ApprovalFormField, nextType: ApprovalFieldType) {
    const patch: Partial<ApprovalFormField> = { type: nextType };
    if ((nextType === "multiple_choice" || nextType === "checkboxes" || nextType === "dropdown" || nextType === "single_select" || nextType === "multi_select") && !field.options?.length) {
      patch.options = [{ id: "opt_1", label: t("approvals.draft.option", { index: 1 }) }, { id: "opt_2", label: t("approvals.draft.option", { index: 2 }) }];
    }
    if (nextType === "linear_scale" && field.scaleMin === undefined) {
      patch.scaleMin = 1;
      patch.scaleMax = 5;
    }
    if (nextType === "rating" && field.ratingMax === undefined) {
      patch.ratingMax = 5;
    }
    if ((nextType === "multiple_choice_grid" || nextType === "checkbox_grid") && !field.gridRows?.length) {
      patch.gridRows = [{ id: "row_1", label: t("approvals.draft.row", { index: 1 }) }];
      patch.gridColumns = [{ id: "col_1", label: t("approvals.draft.column", { index: 1 }) }, { id: "col_2", label: t("approvals.draft.column", { index: 2 }) }];
    }
    if (nextType === "line_items" && !field.columns?.length && !field.lineItemColumns?.length) {
      patch.columns = [
        { id: "description", label: t("approvals.draft.description"), type: "text", required: true },
        { id: "amount", label: t("approvals.draft.amount"), type: "currency", required: true },
      ];
      patch.sumColumnId = "amount";
    }
    updateField(idx, patch);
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
      label: t("approvals.draft.step"),
      mode: "any_one",
      target: { kind: "manager", level: 1 },
    };
    setDraft((prev) => ({ ...prev, nodes: [...prev.nodes, step] }));
  }

  function addBranchNode() {
    const node: ApprovalChainNode = {
      id: `branch-${Date.now()}`,
      kind: "branch",
      label: t("approvals.draft.condition"),
      branches: [
        {
          id: `cond-${Date.now()}`,
          label: t("approvals.draft.branch"),
          when: { kind: "leaf", field: draft.formSchema.amountFieldId || "amount", op: "gt", value: 10000 },
          steps: [
            {
              id: `bstep-${Date.now()}`,
              kind: "step",
              label: t("approvals.draft.escalated"),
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
                <input type="text" value={savedStarterText(draft.slug, "name", draft.name, locale)} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.category")}</span>
                <SelectControl value={categories.includes(draft.category) ? draft.category : ""}
                  onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
                  {categories.map(key => <option key={key} value={key}>{t(`approvals.category.${key}`)}</option>)}
                  <option value="">{t("approvals.form.otherOption")}</option>
                </SelectControl>
              </label>
              {!categories.includes(draft.category) && (
                <label className="ap-field" style={{ flex: 1 }}>
                  <span>{t("approvals.form.otherPlaceholder")}</span>
                  <input type="text" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
                </label>
              )}
              {(departments.length > 0 || draft.scopeDepartmentId) && <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.scopeDepartment")}</span>
                <SelectControl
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
                </SelectControl>
              </label>}
            </div>
            <label className="ap-field">
              <span>{t("approvals.designer.description")}</span>
              <textarea value={savedStarterText(draft.slug, "description", draft.description, locale)} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
          </div>

          <div className="ap-designer-section">
            <div className="ap-row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>{t("approvals.designer.formFields")}</h3>
              <div className="ap-row">
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addSection}>
                  <Layers size={16} />
                  {t("approvals.designer.addSection")}
                </button>
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addField}>
                  <Plus size={16} />
                  {t("approvals.designer.addField")}
                </button>
              </div>
            </div>
            {(draft.formSchema.sections?.length ?? 0) > 1 && (
              <div className="ap-form" style={{ gap: 8 }}>
                {draft.formSchema.sections!.map((sec, sIdx) => (
                  <div key={sec.id} className="ap-row" style={{ padding: 8, background: "var(--ow-color-surface-tonal)", borderRadius: 8 }}>
                    <span className="ap-pill">
                      <Layers size={14} /> {sIdx + 1}
                    </span>
                    <input
                      type="text"
                      style={{ flex: 1.5 }}
                      value={sec.title}
                      onChange={(e) => updateSection(sec.id, { title: e.target.value })}
                    />
                    <label className="ap-row" style={{ gap: 6 }}>
                      <GitBranch size={14} />
                      <SelectControl
                        value={encodeBranch(sec.nextAction)}
                        onChange={(e) => updateSection(sec.id, { nextAction: decodeBranch(e.target.value) })}
                      >
                        <option value="continue">{t("approvals.designer.branchContinue")}</option>
                        <option value="submit">{t("approvals.designer.branchSubmit")}</option>
                        {draft.formSchema.sections!.filter((o) => o.id !== sec.id).map((o) => (
                          <option key={o.id} value={`goto:${o.id}`}>
                            {t("approvals.designer.branchGoTo", { section: o.title || o.id })}
                          </option>
                        ))}
                      </SelectControl>
                    </label>
                    <button type="button" aria-label={t("approvals.action.remove")} onClick={() => removeSection(sec.id)}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="ap-row">
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.designer.amountField")}</span>
                <SelectControl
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
                      {starterText(draft.slug, `field.${f.id}`, f.label, locale)} ({f.id})
                    </option>
                  ))}
                </SelectControl>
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
            {draft.formSchema.fields.map((field, idx) => {
              const hasChoices =
                field.type === "multiple_choice" ||
                field.type === "checkboxes" ||
                field.type === "dropdown" ||
                field.type === "single_select" ||
                field.type === "multi_select";
              const canOptionBranch = field.type === "multiple_choice" || field.type === "dropdown" || field.type === "single_select";
              const normalizedOptions: FormChoiceOption[] = normalizeFieldOptions(field.options) ?? [];
              const hasGrid = field.type === "multiple_choice_grid" || field.type === "checkbox_grid";
              const isText = field.type === "short_answer" || field.type === "short_text" || field.type === "paragraph";
              const isNum = field.type === "number" || field.type === "currency";
              const typeSelectValues: readonly ApprovalFieldType[] = FIELD_TYPES.includes(field.type)
                ? FIELD_TYPES
                : [...FIELD_TYPES, field.type];
              return (
                <div key={idx} className="ap-form" style={{ gap: 8, padding: 10, background: "var(--ow-color-surface-tonal)", borderRadius: 8 }}>
                  <div className="ap-row">
                    <label className="ap-field" style={{ flex: 1 }}>
                      <span>{t("approvals.designer.fieldId")}</span>
                      <input type="text" value={field.id} onChange={(e) => updateField(idx, { id: e.target.value })} />
                    </label>
                    <label className="ap-field" style={{ flex: 1.5 }}>
                      <span>{t("approvals.designer.fieldLabel")}</span>
                      <input type="text" value={starterText(draft.slug, `field.${field.id}`, field.label, locale)} onChange={(e) => updateField(idx, { label: e.target.value })} />
                    </label>
                    <label className="ap-field" style={{ flex: 1.1 }}>
                      <span>{t("approvals.designer.fieldType")}</span>
                      <SelectControl value={field.type} onChange={(e) => changeFieldType(idx, field, e.target.value as ApprovalFieldType)}>
                        {typeSelectValues.map((ft) => (
                          <option key={ft} value={ft}>
                            {t(`approvals.fieldType.${ft}`)}
                          </option>
                        ))}
                      </SelectControl>
                    </label>
                    {(draft.formSchema.sections?.length ?? 0) > 1 && (
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.fieldSection")}</span>
                        <SelectControl
                          value={field.sectionId ?? draft.formSchema.sections![0].id}
                          onChange={(e) => updateField(idx, { sectionId: e.target.value })}
                        >
                          {draft.formSchema.sections!.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.title || s.id}
                            </option>
                          ))}
                        </SelectControl>
                      </label>
                    )}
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

                  {hasChoices && (
                    <div className="ap-form" style={{ gap: 6 }}>
                      {normalizedOptions.map((opt, oIdx) => (
                        <div key={opt.id} className="ap-row">
                          <input
                            type="text"
                            style={{ flex: 1.5 }}
                            value={starterChoice(draft.slug, field, opt.label, locale)}
                            onChange={(e) => {
                              const next = normalizedOptions.map((o, i) => (i === oIdx ? { ...o, label: e.target.value } : o));
                              updateField(idx, { options: next });
                            }}
                          />
                          {canOptionBranch && (draft.formSchema.sections?.length ?? 0) > 1 && (
                            <SelectControl
                              style={{ flex: 1 }}
                              value={encodeBranch(opt.branch)}
                              onChange={(e) => {
                                const next = normalizedOptions.map((o, i) =>
                                  i === oIdx ? { ...o, branch: decodeBranch(e.target.value) } : o,
                                );
                                updateField(idx, { options: next });
                              }}
                            >
                              <option value="continue">{t("approvals.designer.branchContinue")}</option>
                              <option value="submit">{t("approvals.designer.branchSubmit")}</option>
                              {draft.formSchema.sections!.filter((s) => s.id !== field.sectionId).map((s) => (
                                <option key={s.id} value={`goto:${s.id}`}>
                                  {t("approvals.designer.branchGoTo", { section: s.title || s.id })}
                                </option>
                              ))}
                            </SelectControl>
                          )}
                          {normalizedOptions.length > 1 && (
                            <button
                              type="button"
                              aria-label={t("approvals.action.remove")}
                              onClick={() => updateField(idx, { options: normalizedOptions.filter((_, i) => i !== oIdx) })}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                      <div className="ap-row" style={{ gap: 12 }}>
                        <button
                          type="button"
                          className="ap-secondary ap-btn-inline"
                          onClick={() =>
                            updateField(idx, {
                              options: [...normalizedOptions, { id: `opt_${normalizedOptions.length + 1}`, label: t("approvals.draft.option", { index: normalizedOptions.length + 1 }) }],
                            })
                          }
                        >
                          <Plus size={16} />
                          {t("approvals.designer.addOption")}
                        </button>
                        <label className="ap-check">
                          <input
                            type="checkbox"
                            checked={Boolean(field.allowOther)}
                            onChange={(e) => updateField(idx, { allowOther: e.target.checked })}
                          />
                          <span>{t("approvals.designer.allowOther")}</span>
                        </label>
                      </div>
                    </div>
                  )}

                  {field.type === "linear_scale" && (
                    <div className="ap-row">
                      <label className="ap-field" style={{ width: 90 }}>
                        <span>{t("approvals.designer.scaleMin")}</span>
                        <input
                          type="number"
                          value={field.scaleMin ?? 1}
                          onChange={(e) => updateField(idx, { scaleMin: Number(e.target.value) })}
                        />
                      </label>
                      <label className="ap-field" style={{ width: 90 }}>
                        <span>{t("approvals.designer.scaleMax")}</span>
                        <input
                          type="number"
                          value={field.scaleMax ?? 5}
                          onChange={(e) => updateField(idx, { scaleMax: Number(e.target.value) })}
                        />
                      </label>
                    </div>
                  )}

                  {field.type === "rating" && (
                    <label className="ap-field" style={{ width: 120 }}>
                      <span>{t("approvals.designer.ratingMax")}</span>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={field.ratingMax ?? 5}
                        onChange={(e) => updateField(idx, { ratingMax: Math.max(1, Number(e.target.value) || 5) })}
                      />
                    </label>
                  )}

                  {hasGrid && (
                    <div className="ap-row">
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.gridRows")}</span>
                        <input
                          type="text"
                          value={(field.gridRows ?? []).map((r) => r.label).join(", ")}
                          onChange={(e) =>
                            updateField(idx, {
                              gridRows: e.target.value
                                .split(",")
                                .map((s, i) => ({ id: `row_${i + 1}`, label: s.trim() }))
                                .filter((r) => r.label),
                            })
                          }
                        />
                      </label>
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.gridColumns")}</span>
                        <input
                          type="text"
                          value={(field.gridColumns ?? []).map((c) => c.label).join(", ")}
                          onChange={(e) =>
                            updateField(idx, {
                              gridColumns: e.target.value
                                .split(",")
                                .map((s, i) => ({ id: `col_${i + 1}`, label: s.trim() }))
                                .filter((c) => c.label),
                            })
                          }
                        />
                      </label>
                    </div>
                  )}

                  {(isText || isNum) && (
                    <div className="ap-row">
                      {isNum && (
                        <>
                          <label className="ap-field" style={{ width: 110 }}>
                            <span>{t("approvals.designer.validationMin")}</span>
                            <input
                              type="number"
                              value={field.validation?.min ?? field.min ?? ""}
                              onChange={(e) =>
                                updateField(idx, {
                                  min: e.target.value === "" ? undefined : Number(e.target.value),
                                  validation: { ...field.validation, min: e.target.value === "" ? undefined : Number(e.target.value) },
                                })
                              }
                            />
                          </label>
                          <label className="ap-field" style={{ width: 110 }}>
                            <span>{t("approvals.designer.validationMax")}</span>
                            <input
                              type="number"
                              value={field.validation?.max ?? field.max ?? ""}
                              onChange={(e) =>
                                updateField(idx, {
                                  max: e.target.value === "" ? undefined : Number(e.target.value),
                                  validation: { ...field.validation, max: e.target.value === "" ? undefined : Number(e.target.value) },
                                })
                              }
                            />
                          </label>
                        </>
                      )}
                      {isText && (
                        <label className="ap-field" style={{ flex: 1 }}>
                          <span>{t("approvals.designer.validationPattern")}</span>
                          <input
                            type="text"
                            placeholder={t("approvals.designer.validationPatternPlaceholder")}
                            value={field.validation?.pattern ?? ""}
                            onChange={(e) =>
                              updateField(idx, {
                                validation: { ...field.validation, pattern: e.target.value || undefined },
                              })
                            }
                          />
                        </label>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="ap-designer-section">
            <div className="ap-row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>{t("approvals.designer.chainHeading")}</h3>
              <div className="ap-row">
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addStepNode}>
                  <Plus size={16} />
                  {t("approvals.designer.addStep")}
                </button>
                <button type="button" className="ap-secondary ap-btn-inline" onClick={addBranchNode}>
                  <Plus size={16} />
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
                        value={starterText(draft.slug, `node.${node.id}`, node.label, locale)}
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
                      <SelectControl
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
                      </SelectControl>
                    </label>
                    <label className="ap-field" style={{ flex: 1.2 }}>
                      <span>{t("approvals.designer.targetKind")}</span>
                      <SelectControl
                        value={node.target.kind}
                        onChange={(e) => {
                          const kind = e.target.value as ApprovalTargetSpec["kind"];
                          if (kind === "manager") updateTarget(idx, { kind: "manager", level: 1 });
                          else if (kind === "manager_chain")
                            updateTarget(idx, {
                              kind: "manager_chain",
                              stopRule: { kind: "until_approval_limit", source: "manager_chain", currency: draft.formSchema.defaultCurrency || "USD" },
                            });
                          else if (kind === "group") updateTarget(idx, { kind: "group", groupId: "" });
                          else if (kind === "organization_head") updateTarget(idx, { kind: "organization_head" });
                          else if (kind === "department_head") updateTarget(idx, { kind: "department_head" });
                          else if (kind === "role") updateTarget(idx, { kind: "role", roleId: roles[0]?.id ?? "finance-head" });
                          else if (kind === "template_admins") updateTarget(idx, { kind: "template_admins" });
                          else updateTarget(idx, { kind: "users", userIds: [] });
                        }}
                      >
                        <option value="manager">{t("approvals.target.manager")}</option>
                        <option value="users">{t("approvals.target.users")}</option>
                        <option value="manager_chain">{t("approvals.target.manager_chain")}</option>
                        {(departments.length > 0 || node.target.kind === "department_head") && <option value="department_head">{t("approvals.target.department_head")}</option>}
                        <option value="group">{t("approvals.target.group")}</option>
                        <option value="role">{t("approvals.target.role")}</option>
                        <option value="organization_head">{t("approvals.target.organization_head")}</option>
                        <option value="template_admins">{t("approvals.target.template_admins")}</option>
                      </SelectControl>
                    </label>
                    <button
                      type="button"
                      aria-label={t("approvals.action.remove")}
                      onClick={() => setDraft((prev) => ({ ...prev, nodes: prev.nodes.filter((_, i) => i !== idx) }))}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>

                  {node.target.kind === "users" && <ApproverPicker ids={node.target.userIds}
                    onChange={userIds => updateTarget(idx, { kind: "users", userIds })}/>}
                  {node.target.kind === "group" && <div className="ap-field">
                    <PeoplePicker kinds={["group"]} label={t("approvals.target.group")}
                      onPick={entry => updateTarget(idx, { kind: "group", groupId: entry.id })}/>
                    {node.target.groupId && <span>{groups.find(group => node.target.kind === "group" && group.id === node.target.groupId)?.name ?? node.target.groupId}</span>}
                  </div>}
                  {node.target.kind === "manager_chain" && (
                    <div className="ap-row">
                      <label className="ap-field" style={{ flex: 1 }}>
                        <span>{t("approvals.designer.stopRule")}</span>
                        <SelectControl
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
                          {(departments.length > 0 || node.target.stopRule.kind === "until_department_level") && <option value="until_department_level">{t("approvals.stopRule.until_department_level")}</option>}
                          <option value="until_approval_limit">{t("approvals.stopRule.until_approval_limit")}</option>
                        </SelectControl>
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
                      <SelectControl
                        value={node.target.roleId}
                        onChange={(e) => updateTarget(idx, { kind: "role", roleId: e.target.value })}
                      >
                        {roles.length === 0 && <option value={node.target.roleId}>{node.target.roleId}</option>}
                        {roles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                            {r.attributes?.approvalLimit
                              ? ` (${displayMoney(r.attributes.approvalLimit.amount, r.attributes.approvalLimit.currency)})`
                              : ""}
                          </option>
                        ))}
                      </SelectControl>
                    </label>
                  )}
                </div>
              ) : (
                <div key={node.id} className="ap-step">
                  <div className="ap-row" style={{ justifyContent: "space-between" }}>
                    <strong>
                      {node.label ? starterText(draft.slug, `node.${node.id}`, node.label, locale) : t("approvals.designer.branchTitle")}
                    </strong>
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
                        <SelectControl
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
                        </SelectControl>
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
                <SelectControl
                  value={draft.specialCases.approverIsSubmitter}
                  onChange={(e) =>
                    updateSpecialCases({ approverIsSubmitter: e.target.value as "skip" | "escalate_next_level" })
                  }
                >
                  <option value="escalate_next_level">{t("approvals.special.escalateNext")}</option>
                  <option value="skip">{t("approvals.special.skip")}</option>
                </SelectControl>
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.special.duplicateApprover")}</span>
                <SelectControl
                  value={draft.specialCases.duplicateApprover}
                  onChange={(e) =>
                    updateSpecialCases({ duplicateApprover: e.target.value as "auto_pass" | "require_each" })
                  }
                >
                  <option value="auto_pass">{t("approvals.special.autoPass")}</option>
                  <option value="require_each">{t("approvals.special.requireEach")}</option>
                </SelectControl>
              </label>
              <label className="ap-field" style={{ flex: 1 }}>
                <span>{t("approvals.special.noApproverFound")}</span>
                <SelectControl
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
                </SelectControl>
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
                  <RefreshCw size={16} />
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
            <button type="button" className="ap-primary ap-btn-inline" disabled={busy || !draft.name.trim() || needsApprovers} onClick={() => saveTemplate(true)}>
              <Check size={16} />
              {t("approvals.action.savePublish")}
            </button>
            <button type="button" className="ap-secondary" disabled={busy || !draft.name.trim() || needsApprovers} onClick={() => saveTemplate(false)}>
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
                        <strong>{savedStarterText(tpl.slug, "name", tpl.name, locale)}</strong>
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
                        {tpl.canEdit && (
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
                                <Archive size={16} />
                                {t("approvals.action.archive")}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                    {tpl.description && <p className="ap-muted">{savedStarterText(tpl.slug, "description", tpl.description, locale)}</p>}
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
                      <strong>{starter.name}</strong>
                      <span className="ap-pill">{t(`approvals.category.${starter.category}`)}</span>
                    </div>
                    <p className="ap-muted">{starter.description}</p>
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
