import { useEffect, useRef, useState } from "react";
import {
  FEEDBACK_NOTE_MAX_LENGTH,
  feedbackReasons,
  type FeedbackOutputKind,
  type FeedbackReason,
} from "@open-workspace/core/ai-feedback";
import { capability, Flag, notifyFeedbackSubmitted, useFeedbackCapabilityReady } from "./ai-feedback";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { errorText } from "./shell";
import { EllipsisVertical } from "./ui/icons";
import "./ai-feedback.css";

export interface AiReportProblemItemProps {
  outputId: string;
  outputKind: FeedbackOutputKind;
  onSubmitted?: () => void;
}

/**
 * Level 0 "Report a problem" item placed inside a "More" menu (never inline Good/Bad buttons
 * on Level 0 outputs; BP69 X.1 / X.7). Renders nothing when feedback submission is unavailable.
 */
export function AiReportProblemItem({ outputId, outputKind, onSubmitted }: AiReportProblemItemProps) {
  const t = useT();
  const ready = useFeedbackCapabilityReady(capability("copilot.feedback.submit"));
  const [open, setOpen] = useState(false);
  const [selectedReasons, setSelectedReasons] = useState<FeedbackReason[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<string>();

  if (!ready || !outputId.trim()) return null;

  function toggleReason(reason: FeedbackReason) {
    setSelectedReasons((prev) => (prev.includes(reason) ? prev.filter((item) => item !== reason) : [...prev, reason]));
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const trimmedNote = note.trim();
      await callCapability("copilot.feedback.submit", {
        outputId,
        outputKind,
        level: 0,
        channel: "page",
        verdict: "problem",
        reasons: selectedReasons,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      notifyFeedbackSubmitted(outputId);
      setDone(true);
      setOpen(false);
      setSelectedReasons([]);
      setNote("");
      onSubmitted?.();
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="ai-report-problem-item" data-output-id={outputId} data-output-kind={outputKind}>
      <button
        type="button"
        className="ow-fb-report-item"
        aria-expanded={open}
        data-testid="ai-report-problem-trigger"
        onClick={() => {
          setOpen((prev) => !prev);
          setDone(false);
          setFailure(undefined);
        }}
      >
        <Flag size={16} aria-hidden="true" />
        <span>{t("workspace.feedback.reportProblem")}</span>
      </button>

      {done && (
        <p className="ow-fb-ack" role="status" data-testid="ai-report-problem-ack">
          {t("workspace.feedback.thanks")}
        </p>
      )}

      {open && (
        <div className="ow-fb-panel" role="group" aria-label={t("workspace.feedback.reportProblem")} data-testid="ai-report-problem-panel">
          <p className="ow-fb-panel-title">{t("workspace.feedback.reasonsTitle")}</p>
          <div className="ow-fb-chips">
            {feedbackReasons.map((reason) => (
              <button
                key={reason}
                type="button"
                className="ow-fb-chip"
                aria-pressed={selectedReasons.includes(reason)}
                disabled={busy}
                onClick={() => toggleReason(reason)}
              >
                {t(`workspace.feedback.reason.${reason}`)}
              </button>
            ))}
          </div>
          <div className="ow-fb-note-row">
            <input
              type="text"
              className="ow-fb-note"
              value={note}
              maxLength={FEEDBACK_NOTE_MAX_LENGTH}
              disabled={busy}
              aria-label={t("workspace.feedback.noteLabel")}
              placeholder={t("workspace.feedback.notePlaceholder")}
              onChange={(event) => setNote(event.target.value)}
            />
            <button
              type="button"
              className="ow-fb-submit"
              disabled={busy}
              data-testid="ai-report-problem-submit"
              onClick={() => void submit()}
            >
              {t("workspace.feedback.submitDetails")}
            </button>
            <button
              type="button"
              className="ow-fb-dismiss"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t("workspace.feedback.skip")}
            </button>
          </div>
          {failure && (
            <p className="ow-fb-error" role="alert">
              {failure}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Self-contained Level 0 "More" overflow trigger + popover containing `AiReportProblemItem`.
 * Renders nothing when feedback submission is unavailable (X.7).
 */
export function AiReportProblemMenu({ outputId, outputKind }: { outputId: string; outputKind: FeedbackOutputKind }) {
  const t = useT();
  const ready = useFeedbackCapabilityReady(capability("copilot.feedback.submit"));
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!ready || !outputId.trim()) return null;

  return (
    <div ref={containerRef} className="ow-fb-more" data-testid="ai-report-problem-menu">
      <button
        type="button"
        className="ow-fb-more-btn"
        aria-label={t("workspace.moreOptions")}
        title={t("workspace.moreOptions")}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <EllipsisVertical size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="ow-fb-more-menu" role="menu" aria-label={t("workspace.moreOptions")}>
          <AiReportProblemItem outputId={outputId} outputKind={outputKind} onSubmitted={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
