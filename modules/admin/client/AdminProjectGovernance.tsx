import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DECISION_CAPABILITIES, type OutcomeStepDefinition } from "@open-workspace/core/project-records";
import "./project-admin.css";

/*
 * Admin › Apps › Project governance (BP76; Z.9, Z.10; DEC-BP-040, DEC-BP-044, DEC-BP-AT-08).
 *
 * Manages organization decision types, seeds the 11 standard translated starter types,
 * configures rationale requirements, review periods, retention rules, BP56 form bindings,
 * execution targets, and outcome ladder steps, and manages BP21-integrated legal holds
 * with clear litigation-discovery relevance notice. Works 100% without any AI model configured.
 */

interface DecisionTypeRow {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  examples: string[];
  requiredMaterials: string[];
  formTemplateId?: string;
  briefTemplate?: string;
  rationaleRequired: boolean;
  reviewPeriodDays?: number;
  defaultSensitivityLabelId?: string;
  retentionRuleId?: string;
  executionTargetKind: "flow" | "approval_template" | "task_list" | "none";
  executionTargetId?: string;
  outcomeSteps: OutcomeStepDefinition[];
  approvalTemplateId?: string;
  starterKey?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

interface DecisionHoldRow {
  id: string;
  decisionId?: string;
  projectId?: string;
  holdId?: string;
  retentionRuleId?: string;
  pinnedMaterialVersions: Array<{
    decisionId: string;
    materialId: string;
    title: string;
    resourceId?: string;
    revision?: string;
  }>;
  reason: string;
  placedBy: string;
  placedAt: string;
  releasedAt?: string;
  releasedBy?: string;
  active: boolean;
}

interface EditorState {
  id?: string;
  slug: string;
  name: string;
  description: string;
  examplesText: string;
  requiredMaterialsText: string;
  formTemplateId: string;
  briefTemplate: string;
  rationaleRequired: boolean;
  reviewPeriodDays: string;
  defaultSensitivityLabelId: string;
  retentionRuleId: string;
  executionTargetKind: "flow" | "approval_template" | "task_list" | "none";
  executionTargetId: string;
  outcomeStepsText: string;
  enabled: boolean;
}

const EMPTY_EDITOR: EditorState = {
  slug: "",
  name: "",
  description: "",
  examplesText: "",
  requiredMaterialsText: "",
  formTemplateId: "",
  briefTemplate: "",
  rationaleRequired: true,
  reviewPeriodDays: "30",
  defaultSensitivityLabelId: "",
  retentionRuleId: "",
  executionTargetKind: "none",
  executionTargetId: "",
  outcomeStepsText: "approved: Approved\ncompleted: Completed",
  enabled: true,
};

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseOutcomeSteps(text: string): OutcomeStepDefinition[] {
  return parseLines(text).map((line, idx) => {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
      const label = line.slice(colon + 1).trim() || key;
      return { key: key || `step_${idx + 1}`, label, order: idx + 1 };
    }
    const key = line.toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
    return { key: key || `step_${idx + 1}`, label: line, order: idx + 1 };
  });
}

function formatOutcomeSteps(steps: readonly OutcomeStepDefinition[]): string {
  return steps.map((s) => `${s.key}: ${s.label}`).join("\n");
}

function editorFromRow(row: DecisionTypeRow): EditorState {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    examplesText: row.examples.join("\n"),
    requiredMaterialsText: row.requiredMaterials.join("\n"),
    formTemplateId: row.formTemplateId ?? "",
    briefTemplate: row.briefTemplate ?? "",
    rationaleRequired: row.rationaleRequired,
    reviewPeriodDays: row.reviewPeriodDays !== undefined ? String(row.reviewPeriodDays) : "",
    defaultSensitivityLabelId: row.defaultSensitivityLabelId ?? "",
    retentionRuleId: row.retentionRuleId ?? "",
    executionTargetKind: row.executionTargetKind,
    executionTargetId: row.executionTargetId ?? "",
    outcomeStepsText: formatOutcomeSteps(row.outcomeSteps),
    enabled: row.enabled,
  };
}

export default function AdminProjectGovernance() {
  const t = useT();
  const locale = useLocale();
  const [types, setTypes] = useState<DecisionTypeRow[]>([]);
  const [holds, setHolds] = useState<DecisionHoldRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filterText, setFilterText] = useState("");
  const [editing, setEditing] = useState<EditorState | null>(null);

  // Legal hold form state
  const [holdTargetKind, setHoldTargetKind] = useState<"project" | "decision">("project");
  const [holdTargetId, setHoldTargetId] = useState("");
  const [holdReason, setHoldReason] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [typeRes, holdRes] = await Promise.all([
        callCapability<{ types: DecisionTypeRow[] }>(DECISION_CAPABILITIES.typeList, {}),
        callCapability<{ holds: DecisionHoldRow[] }>(DECISION_CAPABILITIES.governanceHoldList, {}),
      ]);
      setTypes(typeRes.types);
      setHolds(holdRes.holds);
      setError("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSeedStarters() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await callCapability<{ created: number; updated: number; skipped: number; types: DecisionTypeRow[] }>(
        DECISION_CAPABILITIES.typeSeedStarters,
        { locale },
      );
      setNotice(
        t("admin.decisions.seededNotice", {
          created: res.created,
          updated: res.updated,
          skipped: res.skipped,
        }),
      );
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveType(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const days = editing.reviewPeriodDays.trim() === "" ? null : Number(editing.reviewPeriodDays);
      await callCapability<DecisionTypeRow>(DECISION_CAPABILITIES.typeUpsert, {
        ...(editing.id ? { id: editing.id } : {}),
        slug: editing.slug.trim(),
        name: editing.name.trim(),
        description: editing.description.trim(),
        examples: parseLines(editing.examplesText),
        requiredMaterials: parseLines(editing.requiredMaterialsText),
        formTemplateId: editing.formTemplateId.trim() || null,
        briefTemplate: editing.briefTemplate.trim() || null,
        rationaleRequired: editing.rationaleRequired,
        reviewPeriodDays: days !== null && Number.isFinite(days) ? Math.max(0, Math.trunc(days)) : null,
        defaultSensitivityLabelId: editing.defaultSensitivityLabelId.trim() || null,
        retentionRuleId: editing.retentionRuleId.trim() || null,
        executionTargetKind: editing.executionTargetKind,
        executionTargetId: editing.executionTargetId.trim() || null,
        outcomeSteps: parseOutcomeSteps(editing.outcomeStepsText),
        enabled: editing.enabled,
      });
      setEditing(null);
      setNotice(t("admin.projects.typeSavedNotice"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteType(row: DecisionTypeRow) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await callCapability(DECISION_CAPABILITIES.typeDelete, { id: row.id });
      setNotice(t("admin.projects.typeDeletedNotice", { name: row.name }));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePlaceHold(event: FormEvent) {
    event.preventDefault();
    if (!holdTargetId.trim() || !holdReason.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await callCapability(DECISION_CAPABILITIES.governanceHoldPlace, {
        ...(holdTargetKind === "project" ? { projectId: holdTargetId.trim() } : { decisionId: holdTargetId.trim() }),
        reason: holdReason.trim(),
      });
      setHoldTargetId("");
      setHoldReason("");
      setNotice(t("admin.decisions.holdPlacedNotice"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleReleaseHold(holdRecordId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await callCapability(DECISION_CAPABILITIES.governanceHoldRelease, { holdRecordId });
      setNotice(t("admin.decisions.holdReleasedNotice"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const filtered = types.filter((row) => {
    const q = filterText.trim().toLowerCase();
    if (!q) return true;
    return row.name.toLowerCase().includes(q) || row.slug.toLowerCase().includes(q) || row.description.toLowerCase().includes(q);
  });

  return (
    <div data-testid="admin-decisions-page">
      <h1>{t("admin.admin.projects.apps.name")}</h1>
      <p className="ad-lead">{t("admin.decisions.lead")}</p>

      {error && <div className="da-banner da-banner--error" role="alert">{error}</div>}
      {notice && <div className="da-banner da-banner--success" role="status">{notice}</div>}

      <div className="da-toolbar">
        <input
          className="ad-input"
          aria-label={t("admin.decisions.searchLabel")}
          placeholder={t("admin.decisions.searchPlaceholder")}
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        <div className="da-actions">
          <button
            type="button"
            className="ad-button"
            data-testid="seed-starter-types-btn"
            disabled={busy}
            onClick={() => void handleSeedStarters()}
          >
            {t("admin.decisions.seedStarters")}
          </button>
          <button
            type="button"
            className="ad-button ad-button--primary"
            data-testid="new-decision-type-btn"
            disabled={busy}
            onClick={() => setEditing({ ...EMPTY_EDITOR })}
          >
            {t("admin.decisions.newType")}
          </button>
        </div>
      </div>

      {editing && (
        <form className="da-card" data-testid="decision-type-editor" onSubmit={(e) => void handleSaveType(e)}>
          <h2>{editing.id ? t("admin.decisions.editTypeHeading") : t("admin.decisions.createTypeHeading")}</h2>
          <div className="da-form-grid">
            <label className="da-field">
              {t("admin.decisions.field.name")}
              <input
                required
                data-testid="type-name-input"
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.slug")}
              <input
                required
                data-testid="type-slug-input"
                value={editing.slug}
                onChange={(e) => setEditing({ ...editing, slug: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.reviewPeriodDays")}
              <input
                type="number"
                min={0}
                max={3650}
                data-testid="type-review-days-input"
                value={editing.reviewPeriodDays}
                onChange={(e) => setEditing({ ...editing, reviewPeriodDays: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.executionTargetKind")}
              <SelectControl
                value={editing.executionTargetKind}
                onChange={(e) =>
                  setEditing({
                    ...editing,
                    executionTargetKind: e.target.value as EditorState["executionTargetKind"],
                  })
                }
              >
                <option value="none">{t("admin.decisions.execKind.none")}</option>
                <option value="approval_template">{t("admin.decisions.execKind.approval_template")}</option>
                <option value="flow">{t("admin.decisions.execKind.flow")}</option>
                <option value="task_list">{t("admin.decisions.execKind.task_list")}</option>
              </SelectControl>
            </label>
            <label className="da-field">
              {t("admin.decisions.field.executionTargetId")}
              <input
                value={editing.executionTargetId}
                onChange={(e) => setEditing({ ...editing, executionTargetId: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.formTemplateId")}
              <input
                value={editing.formTemplateId}
                onChange={(e) => setEditing({ ...editing, formTemplateId: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.retentionRuleId")}
              <input
                value={editing.retentionRuleId}
                onChange={(e) => setEditing({ ...editing, retentionRuleId: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.sensitivityLabelId")}
              <input
                value={editing.defaultSensitivityLabelId}
                onChange={(e) => setEditing({ ...editing, defaultSensitivityLabelId: e.target.value })}
              />
            </label>
            <label className="da-checkbox">
              <input
                type="checkbox"
                data-testid="type-rationale-required-checkbox"
                checked={editing.rationaleRequired}
                onChange={(e) => setEditing({ ...editing, rationaleRequired: e.target.checked })}
              />
              {t("admin.decisions.field.rationaleRequired")}
            </label>
            <label className="da-checkbox">
              <input
                type="checkbox"
                checked={editing.enabled}
                onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })}
              />
              {t("admin.decisions.field.enabled")}
            </label>
            <label className="da-field da-form-full">
              {t("admin.decisions.field.description")}
              <textarea
                value={editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.requiredMaterials")}
              <textarea
                value={editing.requiredMaterialsText}
                onChange={(e) => setEditing({ ...editing, requiredMaterialsText: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.examples")}
              <textarea
                value={editing.examplesText}
                onChange={(e) => setEditing({ ...editing, examplesText: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.briefTemplate")}
              <textarea
                value={editing.briefTemplate}
                onChange={(e) => setEditing({ ...editing, briefTemplate: e.target.value })}
              />
            </label>
            <label className="da-field">
              {t("admin.decisions.field.outcomeSteps")}
              <textarea
                value={editing.outcomeStepsText}
                onChange={(e) => setEditing({ ...editing, outcomeStepsText: e.target.value })}
              />
            </label>
          </div>
          <div className="da-toolbar" style={{ marginBottom: 0 }}>
            <div className="da-actions">
              <button type="submit" className="ad-button ad-button--primary" data-testid="save-decision-type-btn" disabled={busy}>
                {t("admin.decisions.saveType")}
              </button>
              <button type="button" className="ad-button" onClick={() => setEditing(null)}>
                {t("admin.decisions.cancel")}
              </button>
            </div>
          </div>
        </form>
      )}

      <section className="da-card">
        <h2>{t("admin.projects.typesHeading", { count: filtered.length })}</h2>
        {loading ? (
          <LoadingBar label={t("admin.decisions.loading")}/>
        ) : filtered.length === 0 ? (
          <p className="da-muted">{t("admin.decisions.emptyTypes")}</p>
        ) : (
          <div className="ad-scroll"><table className="da-table ad-records" data-testid="decision-types-table">
            <thead>
              <tr>
                <th>{t("admin.decisions.col.name")}</th>
                <th>{t("admin.decisions.col.rationale")}</th>
                <th>{t("admin.decisions.col.reviewDays")}</th>
                <th>{t("admin.decisions.col.execution")}</th>
                <th>{t("admin.decisions.col.steps")}</th>
                <th>{t("admin.decisions.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => (
                <tr key={row.id} data-testid={`decision-type-row-${row.slug}`}>
                  <td>
                    <div>
                      <strong>{row.name}</strong>{" "}
                      <span className="da-muted">({row.slug})</span>
                    </div>
                    <div className="da-muted">{row.description}</div>
                    <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                      {row.starterKey && <span className="da-chip da-chip--starter">{t("admin.decisions.badge.starter")}</span>}
                      {row.approvalTemplateId && <span className="da-chip">{t("admin.decisions.badge.approvalLinked")}</span>}
                      {!row.enabled && <span className="da-chip da-chip--muted">{t("admin.decisions.badge.disabled")}</span>}
                    </div>
                  </td>
                  <td data-label={t("admin.decisions.col.rationale")}>{row.rationaleRequired ? t("admin.decisions.required") : t("admin.projects.optional")}</td>
                  <td data-label={t("admin.decisions.col.reviewDays")}>{row.reviewPeriodDays !== undefined ? t("admin.decisions.daysValue", { days: row.reviewPeriodDays }) : "—"}</td>
                  <td data-label={t("admin.decisions.col.execution")}>{t(`admin.decisions.execKind.${row.executionTargetKind}`)}</td>
                  <td data-label={t("admin.decisions.col.steps")}>{row.outcomeSteps.length}</td>
                  <td>
                    <div className="da-actions">
                      <button
                        type="button"
                        className="ad-button"
                        data-testid={`edit-type-${row.slug}`}
                        onClick={() => setEditing(editorFromRow(row))}
                      >
                        {t("admin.decisions.edit")}
                      </button>
                      <button
                        type="button"
                        className="ad-button"
                        data-testid={`delete-type-${row.slug}`}
                        disabled={busy}
                        onClick={() => void handleDeleteType(row)}
                      >
                        {t("admin.decisions.delete")}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>

      <section className="da-card" data-testid="decision-holds-section">
        <h2>{t("admin.decisions.holdsHeading")}</h2>
        <div className="da-banner da-banner--warn" data-testid="litigation-discovery-notice">
          {t("admin.decisions.litigationNotice")}
        </div>

        <form className="da-form-grid" onSubmit={(e) => void handlePlaceHold(e)}>
          <label className="da-field">
            {t("admin.decisions.hold.targetKind")}
            <SelectControl value={holdTargetKind} onChange={(e) => setHoldTargetKind(e.target.value as "project" | "decision")}>
              <option value="project">{t("admin.decisions.hold.kindProject")}</option>
              <option value="decision">{t("admin.decisions.hold.kindDecision")}</option>
            </SelectControl>
          </label>
          <label className="da-field">
            {t("admin.decisions.hold.targetId")}
            <input
              required
              placeholder={holdTargetKind === "project" ? "proj-alpha" : "dec-123"}
              value={holdTargetId}
              onChange={(e) => setHoldTargetId(e.target.value)}
            />
          </label>
          <label className="da-field">
            {t("admin.decisions.hold.reason")}
            <input
              required
              placeholder={t("admin.decisions.hold.reasonPlaceholder")}
              value={holdReason}
              onChange={(e) => setHoldReason(e.target.value)}
            />
          </label>
          <div style={{ display: "flex", alignItems: "flex-end" }}>
            <button type="submit" className="ad-button ad-button--primary" disabled={busy}>
              {t("admin.decisions.hold.place")}
            </button>
          </div>
        </form>

        {holds.length === 0 ? (
          <p className="da-muted" style={{ marginTop: 12 }}>{t("admin.decisions.holdsEmpty")}</p>
        ) : (
          <div className="ad-scroll"><table className="da-table ad-records">
            <thead>
              <tr>
                <th>{t("admin.decisions.hold.colTarget")}</th>
                <th>{t("admin.decisions.hold.colReason")}</th>
                <th>{t("admin.decisions.hold.colPinned")}</th>
                <th>{t("admin.decisions.hold.colStatus")}</th>
                <th>{t("admin.decisions.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {holds.map((h) => (
                <tr key={h.id}>
                  <td className="ad-record-title">
                    {h.projectId
                      ? t("admin.decisions.hold.targetProject", { id: h.projectId })
                      : t("admin.decisions.hold.targetDecision", { id: h.decisionId ?? "" })}
                  </td>
                  <td data-label={t("admin.decisions.hold.colReason")}>{h.reason}</td>
                  <td data-label={t("admin.decisions.hold.colPinned")}>{t("admin.decisions.hold.pinnedCount", { count: h.pinnedMaterialVersions.length })}</td>
                  <td className="ad-record-status">
                    <span className={`da-chip ${h.active ? "da-chip--active" : "da-chip--muted"}`}>
                      {h.active ? t("admin.decisions.hold.active") : t("admin.decisions.hold.released")}
                    </span>
                  </td>
                  <td>
                    {h.active && (
                      <button type="button" className="ad-button" disabled={busy} onClick={() => void handleReleaseHold(h.id)}>
                        {t("admin.decisions.hold.release")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>
    </div>
  );
}
