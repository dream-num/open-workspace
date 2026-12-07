import { useEffect, useRef, useState } from "react";
import {
  FEEDBACK_NOTE_MAX_LENGTH,
  feedbackReasons,
  type FeedbackOutputKind,
  type FeedbackReason,
  type FeedbackRecord,
} from "@open-workspace/core/ai-feedback";
import {
  capability,
  notifyFeedbackSubmitted,
  ThumbDown,
  ThumbUp,
  useFeedbackCapabilityReady,
} from "./ai-feedback";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { errorText } from "./shell";
import "./ai-feedback.css";

export { AiReportProblemItem, AiReportProblemMenu } from "./AiReportProblemItem";

export interface AiFeedbackControlsProps {
  outputId: string;
  outputKind: FeedbackOutputKind;
  className?: string;
}

/**
 * Quiet Level 2 Good / Bad explicit feedback controls rendered at the end of finished AI outputs
 * (BP69, Requirement X.1 / X.7).
 * - Renders nothing when the feedback submit capability is not ready (e.g., no AI model configured).
 * - Visually low-emphasis until hovered, focused, or actively rated.
 * - Clicking "Good" records immediately, asks nothing more, and fades a short acknowledgement.
 * - Clicking "Bad" records immediately on first click and opens a compact inline strip with the
 *   7 one-tap reason chips and an optional note field; saving details replaces the bare initial
 *   record cleanly so feedback is never double-counted.
 */
export function AiFeedbackControls({ outputId, outputKind, className }: AiFeedbackControlsProps) {
  const t = useT();
  const ready = useFeedbackCapabilityReady(capability("copilot.feedback.submit"));
  const [verdict, setVerdict] = useState<"good" | "bad">();
  const [showBadStrip, setShowBadStrip] = useState(false);
  const [selectedReasons, setSelectedReasons] = useState<FeedbackReason[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [ack, setAck] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const recordedIdRef = useRef<string | undefined>(undefined);
  const fadeTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setVerdict(undefined);
    setShowBadStrip(false);
    setSelectedReasons([]);
    setNote("");
    setAck(undefined);
    setFailure(undefined);
    recordedIdRef.current = undefined;
  }, [outputId]);

  useEffect(() => () => {
    if (fadeTimerRef.current !== undefined) window.clearTimeout(fadeTimerRef.current);
  }, []);

  if (!ready || !outputId.trim()) return null;

  function showFadingAck(text: string) {
    if (fadeTimerRef.current !== undefined) window.clearTimeout(fadeTimerRef.current);
    setAck(text);
    fadeTimerRef.current = window.setTimeout(() => {
      setAck(undefined);
      fadeTimerRef.current = undefined;
    }, 4000);
  }

  async function replacePreviousRecordIfAny(): Promise<void> {
    const prevId = recordedIdRef.current;
    if (!prevId) return;
    recordedIdRef.current = undefined;
    await callCapability("copilot.feedback.delete", { id: prevId }).catch(() => undefined);
  }

  async function onGood() {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    setShowBadStrip(false);
    setSelectedReasons([]);
    setNote("");
    try {
      await replacePreviousRecordIfAny();
      const record = await callCapability<FeedbackRecord>("copilot.feedback.submit", {
        outputId,
        outputKind,
        level: 2,
        channel: "page",
        verdict: "good",
      });
      recordedIdRef.current = record.id;
      setVerdict("good");
      notifyFeedbackSubmitted(outputId);
      showFadingAck(t("workspace.feedback.thanks"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function onBad() {
    if (busy) return;
    if (verdict === "bad" && showBadStrip) {
      setShowBadStrip(false);
      return;
    }
    setBusy(true);
    setFailure(undefined);
    try {
      await replacePreviousRecordIfAny();
      const record = await callCapability<FeedbackRecord>("copilot.feedback.submit", {
        outputId,
        outputKind,
        level: 2,
        channel: "page",
        verdict: "bad",
      });
      recordedIdRef.current = record.id;
      setVerdict("bad");
      setShowBadStrip(true);
      notifyFeedbackSubmitted(outputId);
      showFadingAck(t("workspace.feedback.recorded"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function toggleReason(reason: FeedbackReason) {
    setSelectedReasons((prev) => (prev.includes(reason) ? prev.filter((item) => item !== reason) : [...prev, reason]));
  }

  async function submitBadDetails() {
    if (busy) return;
    const trimmedNote = note.trim();
    if (selectedReasons.length === 0 && !trimmedNote) {
      setShowBadStrip(false);
      showFadingAck(t("workspace.feedback.thanks"));
      return;
    }
    setBusy(true);
    setFailure(undefined);
    try {
      await replacePreviousRecordIfAny();
      const record = await callCapability<FeedbackRecord>("copilot.feedback.submit", {
        outputId,
        outputKind,
        level: 2,
        channel: "page",
        verdict: "bad",
        reasons: selectedReasons,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      recordedIdRef.current = record.id;
      setVerdict("bad");
      setShowBadStrip(false);
      notifyFeedbackSubmitted(outputId);
      showFadingAck(t("workspace.feedback.thanks"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const active = Boolean(verdict || showBadStrip || ack);

  return (
    <div
      className={`ow-fb-controls${active ? " ow-fb-active" : ""}${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={t("workspace.feedback.controlsLabel")}
      data-testid="ai-feedback-controls"
      data-output-id={outputId}
      data-output-kind={outputKind}
    >
      <div className="ow-fb-row">
        <button
          type="button"
          className="ow-fb-btn"
          aria-pressed={verdict === "good"}
          disabled={busy}
          data-testid="ai-feedback-good"
          onClick={() => void onGood()}
        >
          <ThumbUp size={15} aria-hidden="true" />
          <span>{t("workspace.feedback.good")}</span>
        </button>
        <button
          type="button"
          className="ow-fb-btn"
          aria-pressed={verdict === "bad"}
          disabled={busy}
          data-testid="ai-feedback-bad"
          onClick={() => void onBad()}
        >
          <ThumbDown size={15} aria-hidden="true" />
          <span>{t("workspace.feedback.bad")}</span>
        </button>
        {ack && (
          <span className="ow-fb-ack" role="status" data-testid="ai-feedback-ack">
            {ack}
          </span>
        )}
      </div>

      {showBadStrip && (
        <div
          className="ow-fb-panel"
          role="group"
          aria-label={t("workspace.feedback.reasonsTitle")}
          data-testid="ai-feedback-bad-panel"
        >
          <p className="ow-fb-panel-title">{t("workspace.feedback.reasonsTitle")}</p>
          <div className="ow-fb-chips">
            {feedbackReasons.map((reason) => (
              <button
                key={reason}
                type="button"
                className="ow-fb-chip"
                aria-pressed={selectedReasons.includes(reason)}
                disabled={busy}
                data-testid={`ai-feedback-reason-${reason}`}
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
              data-testid="ai-feedback-note"
              onChange={(event) => setNote(event.target.value)}
            />
            <button
              type="button"
              className="ow-fb-submit"
              disabled={busy}
              data-testid="ai-feedback-submit-details"
              onClick={() => void submitBadDetails()}
            >
              {t("workspace.feedback.submitDetails")}
            </button>
            <button
              type="button"
              className="ow-fb-dismiss"
              disabled={busy}
              data-testid="ai-feedback-skip-details"
              onClick={() => {
                setShowBadStrip(false);
                showFadingAck(t("workspace.feedback.thanks"));
              }}
            >
              {t("workspace.feedback.skip")}
            </button>
          </div>
        </div>
      )}

      {failure && (
        <p className="ow-fb-error" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
