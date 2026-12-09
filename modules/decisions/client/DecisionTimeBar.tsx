import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import {
  Check,
  Clock3,
  Link as LinkIcon,
  ListChecks,
  Pencil,
  TriangleAlert,
  X,
} from "@open-workspace/client-core/ui/icons";
import type { DecisionRecord, DecisionState } from "@open-workspace/core/decisions";
import type { EventEnvelope } from "@open-workspace/core/event";

export interface LinkedDecisionTaskView {
  actionId: string;
  taskId: string;
  title: string;
  state: "pending" | "open" | "done" | "dismissed" | "unknown";
  completed: boolean;
  overdue: boolean;
  dueDate?: string;
  dueAt?: string;
  actionStatus: string;
  linkedAt: string;
  linkedBy: string;
  readable: boolean;
}

export interface DecisionTimeView {
  decisionId: string;
  workspaceId: string;
  state: DecisionState;
  deadlineAt?: string;
  earliestOptionClosesAt?: string;
  earliestClosingOptionId?: string;
  earliestClosingOptionTitle?: string;
  effectiveDeadlineAt?: string;
  effectiveDeadlineSource?: "decision" | "option";
  elevateToP0Hours: number;
  deadlineImminent: boolean;
  effectiveFrom?: string;
  effectiveUntil?: string;
  renewalLeadDays: number;
  supersedesDecisionId?: string;
  supersedesDecisionQuestion?: string;
  supersededByDecisionId?: string;
  supersededByDecisionQuestion?: string;
  inForce: boolean;
  validityStatus: "unspecified" | "upcoming" | "in_force" | "lapsing_soon" | "expired" | "superseded";
  deadlineAlertSentAt?: string;
  renewalAlertSentAt?: string;
  linkedTasks: LinkedDecisionTaskView[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface DecisionTimeBarProps {
  decision: DecisionRecord;
  locale: string;
  canEdit: boolean;
  onUpdated(): Promise<void> | void;
}

const TIME_LIVE_EVENTS = [
  ["decisions", "time", "updated"].join("."),
  ["decisions", "deadline", "elevated"].join("."),
  ["decisions", "validity", "lapsing"].join("."),
  ["decisions", "action", "linked"].join("."),
];

function shortDate(iso: string | undefined, locale: string, includeWeekday = false): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return displayDate(ms, locale, {
    ...(includeWeekday ? { weekday: "short" } : {}),
    month: "short",
    day: "numeric",
  });
}

function isoToDateInput(iso: string | undefined): string {
  if (!iso) return "";
  return iso.slice(0, 10);
}

export function DecisionTimeBar({ decision, locale, canEdit, onUpdated }: DecisionTimeBarProps) {
  const t = useT();
  const [time, setTime] = useState<DecisionTimeView | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [deadlineInput, setDeadlineInput] = useState("");
  const [effectiveFromInput, setEffectiveFromInput] = useState("");
  const [effectiveUntilInput, setEffectiveUntilInput] = useState("");
  const [supersedesInput, setSupersedesInput] = useState("");
  const [initialInputs, setInitialInputs] = useState({
    deadline: "",
    effectiveFrom: "",
    effectiveUntil: "",
    supersedes: "",
  });

  const load = useCallback(async () => {
    try {
      const view = await callCapability<DecisionTimeView>("decisions.time.get", {
        decisionId: decision.id,
      });
      setTime(view);
      setError("");
    } catch {
      // Leave bar unobtrusive if unavailable.
    }
  }, [decision.id]);

  useEffect(() => {
    void load();
  }, [load, decision.version, decision.state, decision.options.length, decision.actions.length]);

  useLiveEvents(
    TIME_LIVE_EVENTS,
    useCallback(
      (event: EventEnvelope) => {
        const payload = event.data as { decisionId?: string } | undefined;
        if (!payload?.decisionId || payload.decisionId === decision.id) {
          void load();
        }
      },
      [decision.id, load],
    ),
  );

  function openEditor() {
    const init = {
      deadline: isoToDateInput(time?.deadlineAt ?? decision.time.deadlineAt),
      effectiveFrom: isoToDateInput(time?.effectiveFrom ?? decision.time.effectiveFrom),
      effectiveUntil: isoToDateInput(time?.effectiveUntil ?? decision.time.effectiveUntil),
      supersedes: time?.supersedesDecisionId ?? decision.time.supersedesDecisionId ?? "",
    };
    setInitialInputs(init);
    setDeadlineInput(init.deadline);
    setEffectiveFromInput(init.effectiveFrom);
    setEffectiveUntilInput(init.effectiveUntil);
    setSupersedesInput(init.supersedes);
    setError("");
    setTasksOpen(false);
    setEditOpen((prev) => !prev);
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      // Only send fields the editor actually changed so existing non-17:00 ISO timestamps are preserved verbatim.
      const payload: Record<string, unknown> = {
        decisionId: decision.id,
      };
      if (deadlineInput !== initialInputs.deadline) {
        payload.deadlineAt = deadlineInput ? `${deadlineInput}T17:00:00.000Z` : null;
      }
      if (effectiveFromInput !== initialInputs.effectiveFrom) {
        payload.effectiveFrom = effectiveFromInput ? `${effectiveFromInput}T00:00:00.000Z` : null;
      }
      if (effectiveUntilInput !== initialInputs.effectiveUntil) {
        payload.effectiveUntil = effectiveUntilInput ? `${effectiveUntilInput}T23:59:59.000Z` : null;
      }
      const trimmedSupersedes = supersedesInput.trim();
      if (trimmedSupersedes !== initialInputs.supersedes.trim()) {
        payload.supersedesDecisionId = trimmedSupersedes ? trimmedSupersedes : null;
      }
      const updated = await callCapability<DecisionTimeView>("decisions.time.set", payload);
      setTime(updated);
      setEditOpen(false);
      await onUpdated();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  const effectiveDeadline = time?.effectiveDeadlineAt ?? decision.time.deadlineAt;
  const effectiveSource = time?.effectiveDeadlineSource ?? (effectiveDeadline ? "decision" : undefined);
  const deadlineImminent = Boolean(time?.deadlineImminent);
  const effectiveFrom = time?.effectiveFrom ?? decision.time.effectiveFrom;
  const effectiveUntil = time?.effectiveUntil ?? decision.time.effectiveUntil;
  const supersededById = time?.supersededByDecisionId ?? decision.time.supersededByDecisionId;
  const supersedesId = time?.supersedesDecisionId ?? decision.time.supersedesDecisionId;
  const linkedTasks = time?.linkedTasks ?? [];
  const completedTasksCount = linkedTasks.filter((task) => task.completed).length;

  const hasAnyChip = Boolean(
    effectiveDeadline || effectiveFrom || effectiveUntil || supersededById || supersedesId || linkedTasks.length > 0,
  );

  if (!hasAnyChip && !canEdit) {
    return null;
  }

  let validityLabel = "";
  if (effectiveFrom && effectiveUntil) {
    const key =
      time?.validityStatus === "expired"
        ? "decisions.time.expiredRange"
        : time?.validityStatus === "upcoming"
          ? "decisions.time.upcomingRange"
          : "decisions.time.inForceRange";
    validityLabel = t(key, {
      from: shortDate(effectiveFrom, locale),
      until: shortDate(effectiveUntil, locale),
    });
  } else if (effectiveFrom) {
    validityLabel = t("decisions.time.effectiveFrom", { from: shortDate(effectiveFrom, locale) });
  } else if (effectiveUntil) {
    validityLabel = t("decisions.time.effectiveUntil", { until: shortDate(effectiveUntil, locale) });
  }

  return (
    <div className="dc-time-bar-wrap" data-testid="decision-time-bar">
      <div className="dc-time-bar">
        {effectiveDeadline && (
          <span
            className={`dc-pill dc-time-chip${deadlineImminent ? " dc-time-chip-imminent" : ""}`}
            data-testid="decision-time-deadline-chip"
            data-source={effectiveSource}
            data-imminent={deadlineImminent ? "true" : "false"}
          >
            {deadlineImminent ? <TriangleAlert size={13} aria-hidden /> : <Clock3 size={13} aria-hidden />}
            <span>
              {effectiveSource === "option"
                ? t("decisions.time.closesOption", {
                    when: shortDate(effectiveDeadline, locale, true),
                    option: time?.earliestClosingOptionTitle ?? t("decisions.time.optionFallback"),
                  })
                : t("decisions.time.deadlineChip", {
                    when: shortDate(effectiveDeadline, locale, true),
                  })}
            </span>
          </span>
        )}

        {supersededById ? (
          <a
            href={`#/decisions/${encodeURIComponent(supersededById)}`}
            className="dc-pill dc-time-chip dc-time-chip-link dc-time-chip-superseded"
            data-testid="decision-time-superseded-link"
          >
            <LinkIcon size={13} aria-hidden />
            <span>
              {t("decisions.time.supersededBy", {
                target: time?.supersededByDecisionQuestion ?? supersededById,
              })}
            </span>
          </a>
        ) : validityLabel ? (
          <span
            className={`dc-pill dc-time-chip${
              time?.validityStatus === "lapsing_soon"
                ? " dc-time-chip-warning"
                : time?.validityStatus === "in_force"
                  ? " dc-time-chip-active"
                  : ""
            }`}
            data-testid="decision-time-validity-chip"
            data-validity-status={time?.validityStatus ?? "unspecified"}
          >
            {validityLabel}
          </span>
        ) : null}

        {supersedesId && (
          <a
            href={`#/decisions/${encodeURIComponent(supersedesId)}`}
            className="dc-pill dc-time-chip dc-time-chip-link"
            data-testid="decision-time-supersedes-link"
          >
            <LinkIcon size={13} aria-hidden />
            <span>
              {t("decisions.time.supersedes", {
                target: time?.supersedesDecisionQuestion ?? supersedesId,
              })}
            </span>
          </a>
        )}

        {linkedTasks.length > 0 && (
          <button
            type="button"
            className="dc-pill dc-time-chip dc-time-chip-btn"
            data-testid="decision-time-tasks-pill"
            aria-expanded={tasksOpen}
            onClick={() => {
              setEditOpen(false);
              setTasksOpen((prev) => !prev);
            }}
          >
            <ListChecks size={13} aria-hidden />
            <span>
              {t("decisions.time.linkedTasksPill", {
                done: completedTasksCount,
                total: linkedTasks.length,
              })}
            </span>
          </button>
        )}

        {canEdit && (
          <button
            type="button"
            className="dc-pill dc-time-chip dc-time-chip-btn"
            data-testid="decision-time-edit-btn"
            aria-expanded={editOpen}
            onClick={openEditor}
          >
            <Pencil size={12} aria-hidden />
            <span>{hasAnyChip ? t("decisions.time.editButton") : t("decisions.time.setButton")}</span>
          </button>
        )}
      </div>

      {tasksOpen && linkedTasks.length > 0 && (
        <div className="dc-time-popover" data-testid="decision-time-tasks-popover">
          <div className="dc-time-popover-head">
            <strong>{t("decisions.time.linkedTasksHeading")}</strong>
            <button
              type="button"
              className="dc-icon-btn"
              aria-label={t("decisions.new.close")}
              onClick={() => setTasksOpen(false)}
            >
              <X size={15} aria-hidden />
            </button>
          </div>
          <ul className="dc-time-task-list">
            {linkedTasks.map((task) => (
              <li key={task.actionId} className="dc-time-task-item" data-testid={`decision-time-task-${task.taskId}`}>
                <span className={`dc-time-task-status${task.completed ? " dc-time-task-done" : ""}`}>
                  {task.completed ? <Check size={12} aria-hidden /> : <Clock3 size={12} aria-hidden />}
                </span>
                {task.readable ? (
                  <a href={`#/calendar/tasks/item/${encodeURIComponent(task.taskId)}`} className="dc-time-task-title">
                    {task.title}
                  </a>
                ) : (
                  <span className="dc-muted dc-time-task-title" data-testid={`decision-time-task-restricted-${task.taskId}`}>
                    {t("decisions.time.restrictedTask")}
                  </span>
                )}
                {task.readable && task.dueDate && <span className="dc-muted">{task.dueDate}</span>}
                <span className="dc-pill">{t(`decisions.time.taskState.${task.state}`)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {editOpen && canEdit && (
        <form
          className="dc-time-popover"
          data-testid="decision-time-edit-popover"
          onSubmit={(e) => void handleSave(e)}
        >
          <div className="dc-time-popover-head">
            <strong>{t("decisions.time.editHeading")}</strong>
            <button
              type="button"
              className="dc-icon-btn"
              aria-label={t("decisions.new.close")}
              onClick={() => setEditOpen(false)}
            >
              <X size={15} aria-hidden />
            </button>
          </div>
          {error && <p className="dc-error" role="alert" style={{ margin: 0 }}>{error}</p>}
          <div className="dc-time-form-grid">
            <label className="dc-field">
              {t("decisions.time.field.deadline")}
              <input
                type="date"
                data-testid="decision-time-input-deadline"
                value={deadlineInput}
                onChange={(e) => setDeadlineInput(e.target.value)}
              />
            </label>
            <label className="dc-field">
              {t("decisions.time.field.effectiveFrom")}
              <input
                type="date"
                data-testid="decision-time-input-effective-from"
                value={effectiveFromInput}
                onChange={(e) => setEffectiveFromInput(e.target.value)}
              />
            </label>
            <label className="dc-field">
              {t("decisions.time.field.effectiveUntil")}
              <input
                type="date"
                data-testid="decision-time-input-effective-until"
                value={effectiveUntilInput}
                onChange={(e) => setEffectiveUntilInput(e.target.value)}
              />
            </label>
            <label className="dc-field">
              {t("decisions.time.field.supersedes")}
              <input
                type="text"
                data-testid="decision-time-input-supersedes"
                value={supersedesInput}
                placeholder={t("decisions.time.field.supersedesPlaceholder")}
                onChange={(e) => setSupersedesInput(e.target.value)}
              />
            </label>
          </div>
          <div className="dc-time-popover-actions">
            <button
              type="button"
              className="dc-secondary"
              data-testid="decision-time-cancel-btn"
              disabled={saving}
              onClick={() => setEditOpen(false)}
            >
              {t("decisions.time.cancelButton")}
            </button>
            <button
              type="submit"
              className="dc-primary"
              data-testid="decision-time-save-btn"
              disabled={saving}
            >
              {t("decisions.time.saveButton")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
