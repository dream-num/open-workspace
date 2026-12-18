import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { Bolt, Eye, Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { Department } from "@open-workspace/core/departments";
import {
  dynamicGroupBuiltInAttributes,
  dynamicGroupLeafOperators,
  formatDynamicRuleCel,
  parseDynamicRuleCel,
  type DynamicGroupBuiltInAttribute,
  type DynamicGroupLeafOperator,
  type DynamicGroupRule,
} from "@open-workspace/core/dynamic-groups";
import type { Group, Member } from "@open-workspace/core/organization";
import { GroupPerson } from "./GroupRoster";
import { capability, Failure, useAnswer, useRefusal } from "./shared";

export interface DynamicGroupPreviewMember {
  userId: string;
  name: string;
  email?: string;
  title?: string;
  departmentPath?: string;
}

export interface DynamicGroupPreviewResult {
  rule: DynamicGroupRule;
  expression: string;
  matchCount: number;
  members: DynamicGroupPreviewMember[];
}

export interface DynamicGroupDetail {
  id: string;
  workspace: string;
  name: string;
  email?: string;
  description?: string;
  kind: "dynamic";
  createdAt: number;
  memberCount: number;
  rule: DynamicGroupRule;
  expression: string;
  lastEvaluatedAt?: number;
  updatedAt: number;
  updatedBy: string;
  members?: DynamicGroupPreviewMember[];
}

interface ConditionRow {
  id: string;
  attribute: string;
  customKey: string;
  op: DynamicGroupLeafOperator;
  value: string;
}

const CUSTOM_ATTR_SENTINEL = "__custom__";

function makeRow(seed = 1): ConditionRow {
  return {
    id: `cond-${seed}-${Math.random().toString(36).slice(2, 6)}`,
    attribute: "title",
    customKey: "",
    op: "eq",
    value: "",
  };
}

function rowToRule(row: ConditionRow): DynamicGroupRule | undefined {
  const attr = row.attribute === CUSTOM_ATTR_SENTINEL
    ? (row.customKey.trim() ? `custom.${row.customKey.trim().toLowerCase()}` : "")
    : row.attribute;
  if (!attr) return undefined;
  if (row.op === "exists") {
    return { op: "exists", attribute: attr };
  }
  const raw = row.value.trim();
  if (!raw) return undefined;
  if (row.op === "in") {
    const values = raw.split(",").map((part) => part.trim()).filter(Boolean);
    if (values.length === 0) return undefined;
    return { op: "in", attribute: attr, values };
  }
  if (row.op === "contains" || row.op === "startsWith") {
    return { op: row.op, attribute: attr, value: raw };
  }
  return { op: row.op, attribute: attr, value: raw };
}

function decomposeRuleForVisual(rule: DynamicGroupRule): {
  combinator: "and" | "or";
  negated: boolean;
  rows: ConditionRow[];
} | undefined {
  let inner = rule;
  let negated = false;
  if (inner.op === "not") {
    negated = true;
    inner = inner.rule;
  }
  let combinator: "and" | "or" = "and";
  let leaves: readonly DynamicGroupRule[];
  if (inner.op === "and" || inner.op === "or") {
    combinator = inner.op;
    leaves = inner.rules;
  } else {
    leaves = [inner];
  }
  const rows: ConditionRow[] = [];
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    if (leaf.op === "and" || leaf.op === "or" || leaf.op === "not") return undefined;
    const isCustom = leaf.attribute.startsWith("custom.");
    const attribute = isCustom ? CUSTOM_ATTR_SENTINEL : leaf.attribute;
    const customKey = isCustom ? leaf.attribute.slice("custom.".length) : "";
    let value = "";
    if (leaf.op === "in") value = leaf.values.map(String).join(", ");
    else if (leaf.op !== "exists") value = String(leaf.value);
    rows.push({
      id: `init-${i}`,
      attribute,
      customKey,
      op: leaf.op,
      value,
    });
  }
  return { combinator, negated, rows: rows.length > 0 ? rows : [makeRow(1)] };
}

/**
 * Dialog for creating or editing a Dynamic Group (BP57 Step C):
 * - Visual AND/OR/NOT rule builder over strictly non-self-editable attributes
 * - Optional CEL expression editor toggle
 * - Live Preview showing exact matching members before saving
 */
export function DynamicGroupDialog({
  policy,
  group,
  initialRecord,
  onClose,
  onSaved,
}: {
  policy?: boolean;
  group?: Group;
  initialRecord?: DynamicGroupDetail;
  onClose: () => void;
  onSaved: (record: DynamicGroupDetail) => void;
}) {
  const t = useT();
  const refusal = useRefusal();
  const departments = useAnswer<{ departments: Department[] }>("organization.department.list");
  const groups = useAnswer<Group[]>("organization.group.list");
  const members = useAnswer<Member[]>("organization.member.list");
  const pictures = useMemo(() => new Map(members.answer?.map(member => [member.userId, member.picture])), [members.answer]);

  const [name, setName] = useState(group?.name ?? "");
  const [policyOnly, setPolicyOnly] = useState(group?.policyOnly ?? policy ?? false);
  const [email, setEmail] = useState(group?.email ?? "");
  const [description, setDescription] = useState(group?.description ?? "");

  const [mode, setMode] = useState<"visual" | "cel">("visual");
  const [combinator, setCombinator] = useState<"and" | "or">("and");
  const [negated, setNegated] = useState(false);
  const [rows, setRows] = useState<ConditionRow[]>(() => [makeRow(1)]);
  const [celText, setCelText] = useState(initialRecord?.expression ?? group?.ruleExpression ?? "");

  const [preview, setPreview] = useState<DynamicGroupPreviewResult | undefined>();
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (!initialRecord) return;
    setCelText(initialRecord.expression);
    const visual = decomposeRuleForVisual(initialRecord.rule);
    if (visual) {
      setMode("visual");
      setCombinator(visual.combinator);
      setNegated(visual.negated);
      setRows(visual.rows);
    } else {
      setMode("cel");
    }
  }, [initialRecord]);

  const builtRule = useMemo<DynamicGroupRule | undefined>(() => {
    const parsed = rows.map(rowToRule).filter((item): item is DynamicGroupRule => Boolean(item));
    if (!parsed.length || parsed.length !== rows.length) return undefined;
    const combined: DynamicGroupRule = parsed.length === 1 ? parsed[0]! : { op: combinator, rules: parsed };
    return negated ? { op: "not", rule: combined } : combined;
  }, [rows, combinator, negated]);

  const visualExpression = useMemo(
    () => (builtRule ? formatDynamicRuleCel(builtRule) : ""),
    [builtRule],
  );

  const activeDepartments = useMemo(
    () => (departments.answer?.departments ?? []).filter((d) => d.state === "active"),
    [departments.answer],
  );
  const otherGroups = useMemo(
    () => (groups.answer ?? []).filter((g) => g.id !== group?.id),
    [groups.answer, group?.id],
  );
  const activeMembers = useMemo(
    () => (members.answer ?? []).filter((m) => m.state === "active" && m.role !== "guest"),
    [members.answer],
  );

  const switchMode = (next: "visual" | "cel") => {
    setFailure("");
    if (mode === next) return;
    setPreview(undefined);
    if (next === "cel") {
      if (visualExpression) setCelText(visualExpression);
      setMode("cel");
    } else {
      if (celText.trim()) {
        const parsed = parseDynamicRuleCel(celText);
        if (parsed.ok) {
          const visual = decomposeRuleForVisual(parsed.rule);
          if (visual) {
            setCombinator(visual.combinator);
            setNegated(visual.negated);
            setRows(visual.rows);
            setMode("visual");
            return;
          }
        }
        setFailure(t("organization.dynamic.cannotSwitchVisual"));
        return;
      }
      setMode("visual");
    }
  };

  const payloadForRule = (): { rule?: DynamicGroupRule; expression?: string } | undefined => {
    if (mode === "cel") {
      const expr = celText.trim();
      return expr ? { expression: expr } : undefined;
    }
    return builtRule ? { rule: builtRule } : undefined;
  };

  const runPreview = async () => {
    if (previewBusy || saving) return;
    const rulePayload = payloadForRule();
    if (!rulePayload) {
      setFailure(t("organization.dynamic.ruleRequired"));
      return;
    }
    setPreview(undefined);
    setPreviewBusy(true);
    setFailure("");
    try {
      const result = await capability<DynamicGroupPreviewResult>("organization.group.dynamic.preview", {
        ...rulePayload,
        ...(group ? { excludeGroupId: group.id } : {}),
      });
      setPreview(result);
    } catch (error) {
      setPreview(undefined);
      setFailure(refusal(error));
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (previewBusy || saving) return;
    const rulePayload = payloadForRule();
    if (!name.trim() || !rulePayload) {
      setFailure(t("organization.dynamic.ruleRequired"));
      return;
    }
    setSaving(true);
    setFailure("");
    try {
      const saved = group
        ? await capability<DynamicGroupDetail>("organization.group.dynamic.update", {
            id: group.id,
            name: name.trim(),
            email: email.trim() || null,
            description: description.trim() || null,
            ...rulePayload,
          })
        : await capability<DynamicGroupDetail>("organization.group.dynamic.create", {
            name: name.trim(),
            policyOnly,
            ...(!policyOnly && email.trim() ? { email: email.trim() } : {}),
            ...(description.trim() ? { description: description.trim() } : {}),
            ...rulePayload,
          });
      onSaved(saved);
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setSaving(false);
    }
  };

  const updateRow = (id: string, patch: Partial<ConditionRow>) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setPreview(undefined);
  };

  const removeRow = (id: string) => {
    setRows((current) => (current.length > 1 ? current.filter((row) => row.id !== id) : current));
    setPreview(undefined);
  };

  const renderValueControl = (row: ConditionRow) => {
    if (row.op === "exists") {
      return <span className="og-hint">{t("organization.dynamic.noValueNeeded")}</span>;
    }
    if ((row.attribute === "department" || row.attribute === "department_and_below") && (row.op === "eq" || row.op === "neq") && activeDepartments.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          aria-label={t("organization.dynamic.value")}
          value={row.value}
          onChange={(e) => updateRow(row.id, { value: e.target.value })}
        >
          <option value="">{t("organization.dynamic.chooseDepartment")}</option>
          {activeDepartments.map((dept) => (
            <option key={dept.id} value={dept.id}>{dept.displayPath ?? dept.name}</option>
          ))}
        </SelectControl>
      );
    }
    if (row.attribute === "memberOf" && (row.op === "eq" || row.op === "neq") && otherGroups.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          aria-label={t("organization.dynamic.value")}
          value={row.value}
          onChange={(e) => updateRow(row.id, { value: e.target.value })}
        >
          <option value="">{t("organization.dynamic.chooseGroup")}</option>
          {otherGroups.map((g) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </SelectControl>
      );
    }
    if (row.attribute === "manager" && (row.op === "eq" || row.op === "neq") && activeMembers.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          aria-label={t("organization.dynamic.value")}
          value={row.value}
          onChange={(e) => updateRow(row.id, { value: e.target.value })}
        >
          <option value="">{t("organization.dynamic.chooseManager")}</option>
          {activeMembers.map((m) => (
            <option key={m.userId} value={m.userId}>{m.name}{m.email ? ` (${m.email})` : ""}</option>
          ))}
        </SelectControl>
      );
    }
    return (
      <input
        className="ad-input"
        aria-label={t("organization.dynamic.value")}
        value={row.value}
        placeholder={row.op === "in" ? t("organization.dynamic.inPlaceholder") : t("organization.dynamic.valuePlaceholder")}
        onChange={(e) => updateRow(row.id, { value: e.target.value })}
      />
    );
  };

  return (
    <Modal className="og-dialog og-dynamic-dialog" labelledBy="og-dynamic-title" onClose={onClose}>
      <h2 id="og-dynamic-title">
        <Bolt size={24}/>
        {group ? t("organization.dynamic.editTitle") : t("organization.dynamic.createTitle")}
      </h2>
      <p>{t("organization.dynamic.lead")}</p>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <Failure text={failure}/>
        <label className="og-field">
          {t("organization.name")}
          <input value={name} onChange={(e) => setName(e.target.value)} required/>
        </label>
        <div className="og-attr-grid">
          {!group && <label className="og-check"><Checkbox checked={policyOnly} onChange={e => setPolicyOnly(e.target.checked)}/>{t("organization.groups.policyOnly")}</label>}
          {!policyOnly && <label className="og-field">
            {t("organization.groups.address")}
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)}/>
          </label>}
          <label className="og-field">
            {t("organization.description")}
            <input value={description} onChange={(e) => setDescription(e.target.value)}/>
          </label>
        </div>

        <fieldset className="og-dynamic-controls" disabled={previewBusy || saving} aria-busy={previewBusy}>
          <div className="og-dynamic-mode-bar">
            <span className="og-dynamic-section-label">{t("organization.dynamic.ruleHeading")}</span>
            <div className="og-inline">
              <button
                type="button"
                className={`ad-button ${mode === "visual" ? "primary" : ""}`}
                aria-pressed={mode === "visual"} onClick={() => switchMode("visual")}
              >
                {t("organization.dynamic.modeVisual")}
              </button>
              <button
                type="button"
                className={`ad-button ${mode === "cel" ? "primary" : ""}`}
                aria-pressed={mode === "cel"} onClick={() => switchMode("cel")}
              >
                {t("organization.dynamic.modeCel")}
              </button>
            </div>
          </div>

          {mode === "visual" ? (
            <div className="og-dynamic-builder">
              <div className="og-dynamic-combinator">
                <label className="og-field">
                  {t("organization.dynamic.matchLogic")}
                  <SelectControl
                    className="ad-input"
                    value={combinator}
                    onChange={(e) => { setCombinator(e.target.value as "and" | "or"); setPreview(undefined); }}
                  >
                    <option value="and">{t("organization.dynamic.matchAll")}</option>
                    <option value="or">{t("organization.dynamic.matchAny")}</option>
                  </SelectControl>
                </label>
                <label className="og-check og-dynamic-negate">
                  <Checkbox
                    checked={negated}
                    onChange={(e) => { setNegated(e.target.checked); setPreview(undefined); }}
                  />
                  <span>{t("organization.dynamic.negateRule")}</span>
                </label>
              </div>

              <div className="og-dynamic-rows">
                {rows.map((row) => (
                  <div key={row.id} className="og-dynamic-row">
                    <SelectControl
                      className="ad-input"
                      aria-label={t("organization.dynamic.attribute")}
                      value={row.attribute}
                      onChange={(e) => updateRow(row.id, { attribute: e.target.value, value: "" })}
                    >
                      {dynamicGroupBuiltInAttributes.map((attr: DynamicGroupBuiltInAttribute) => (
                        <option key={attr} value={attr}>{t(`organization.dynamic.attr.${attr}`)}</option>
                      ))}
                      <option value={CUSTOM_ATTR_SENTINEL}>{t("organization.dynamic.attr.custom")}</option>
                    </SelectControl>
                    {row.attribute === CUSTOM_ATTR_SENTINEL && (
                      <input
                        className="ad-input"
                        aria-label={t("organization.dynamic.customKey")}
                        placeholder={t("organization.dynamic.customKeyPlaceholder")}
                        value={row.customKey}
                        onChange={(e) => updateRow(row.id, { customKey: e.target.value })}
                      />
                    )}
                    <SelectControl
                      className="ad-input"
                      aria-label={t("organization.dynamic.operator")}
                      value={row.op}
                      onChange={(e) => updateRow(row.id, { op: e.target.value as DynamicGroupLeafOperator })}
                    >
                      {dynamicGroupLeafOperators.map((op) => (
                        <option key={op} value={op}>{t(`organization.dynamic.op.${op}`)}</option>
                      ))}
                    </SelectControl>
                    {renderValueControl(row)}
                    {rows.length > 1 && (
                      <button
                        type="button"
                        className="ad-button og-icon"
                        aria-label={t("organization.dynamic.removeCondition")}
                        onClick={() => removeRow(row.id)}
                      >
                        <Trash2 size={16}/>
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="og-inline">
                <button
                  type="button"
                  className="ad-button"
                  onClick={() => { setPreview(undefined); setRows(current => [...current, makeRow(current.length + 1)]); }}
                >
                  <Plus size={16}/>{t("organization.dynamic.addCondition")}
                </button>
              </div>

              {visualExpression && (
                <div className="og-dynamic-expr">
                  <span className="og-hint">{t("organization.dynamic.expressionPreview")}</span>
                  <code className="ad-code">{visualExpression}</code>
                </div>
              )}
            </div>
          ) : (
            <label className="og-field">
              {t("organization.dynamic.celLabel")}
              <textarea
                rows={3}
                value={celText}
                placeholder='title == "Sales manager" && department_and_below == "dept-sales"'
                onChange={(e) => { setCelText(e.target.value); setPreview(undefined); }}
              />
              <span className="og-hint">{t("organization.dynamic.celHint")}</span>
            </label>
          )}

          <div className="og-dynamic-preview-actions">
            <button
              type="button"
              className="ad-button"
              disabled={previewBusy || !payloadForRule()}
              onClick={() => void runPreview()}
            >
              <Eye size={16}/>{previewBusy ? t("organization.loading") : t("organization.dynamic.previewAction")}
            </button>
          </div>
        </fieldset>
        {preview && (
          <div className="og-csv-preview" role="region" aria-label={t("organization.dynamic.previewResultHeading")}>
            <p className="og-csv-summary">
              {t("organization.dynamic.previewCount", { count: preview.matchCount })}
            </p>
            <p className="og-hint"><code className="ad-code">{preview.expression}</code></p>
            {preview.members.length === 0 ? (
              <p className="og-hint">{t("organization.dynamic.previewEmpty")}</p>
            ) : (
              <div className="og-csv-table-wrap">
                <table className="ad-table ad-records og-table">
                  <thead>
                    <tr>
                      <th>{t("organization.name")}</th>
                      <th>{t("organization.email")}</th>
                      <th>{t("organization.dirAdmin.field.title")}</th>
                      <th>{t("organization.orgRoles.department")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.members.map((member) => (
                      <tr key={member.userId}>
                        <td className="ad-record-title"><GroupPerson id={member.userId} name={member.name} picture={pictures.get(member.userId)} size={28}/></td>
                        <td data-label={t("organization.email")}>{member.email ?? "—"}</td>
                        <td data-label={t("organization.dirAdmin.field.title")}>{member.title ?? "—"}</td>
                        <td data-label={t("organization.orgRoles.department")}>{member.departmentPath ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
          <button
            type="submit"
            className="text-button primary"
            disabled={previewBusy || saving || !name.trim() || !payloadForRule()}
          >
            {group ? t("organization.save") : t("organization.create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
