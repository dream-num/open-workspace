import { displayDate } from "./model";
import { useEffect, useRef, useState } from "react";
import {
  FEEDBACK_NOTE_MAX_LENGTH,
  feedbackReasons,
  type FeedbackOutputKind,
  type FeedbackPromptOffer,
  type FeedbackReason,
  type FeedbackRecord,
} from "@open-workspace/core/ai-feedback";
import {
  AI_FEEDBACK_SUBMITTED_EVENT,
  capability,
  useFeedbackCapabilityReady,
} from "./ai-feedback";
import { callCapability } from "./capabilities";
import { useLocale, useT } from "./i18n";
import { errorText } from "./shell";
import { composing, embedded } from "./text";
import { X } from "./ui/icons";
import "./ai-feedback.css";

export interface AiFeedbackRequestBarProps {
  outputId: string;
  outputKind?: FeedbackOutputKind;
  featureId?: string;
  taskId?: string;
  skillId?: string;
  releaseId?: string;
  className?: string;
}

/**
 * Inline, strictly non-modal Level 3 feedback request strip placed at natural output endings
 * (BP69, Requirement X.1 / X.7).
 * - Never renders a dialog/modal and renders nothing when the feedback request lookup capability is
 *   unavailable (no model configured) or returns `{ prompt: null }`.
 * - Clearly names who is asking (`askerLabel`), what is being evaluated, when the request ends,
 *   and the prompt question, with lightweight "Useful" / "Not useful" actions and silent dismiss (×).
 * - Never calls `delete` on Level 3 submissions so the daily 1/person prompt ledger stays intact.
 */
export function AiFeedbackRequestBar({
  outputId,
  outputKind,
  featureId,
  taskId,
  skillId,
  releaseId,
  className,
}: AiFeedbackRequestBarProps) {
  const t = useT();
  const locale = useLocale();
  const ready = useFeedbackCapabilityReady(capability("copilot.feedbackRequest.next"));
  const [offer, setOffer] = useState<FeedbackPromptOffer | null>(null);
  const [showNotUsefulDetails, setShowNotUsefulDetails] = useState(false);
  const [selectedReasons, setSelectedReasons] = useState<FeedbackReason[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [ack, setAck] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const busyRef = useRef(false);
  const fadeTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    generationRef.current += 1;
    const gen = generationRef.current;
    busyRef.current = false;
    if (fadeTimerRef.current !== undefined) {
      window.clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = undefined;
    }
    setBusy(false);
    setOffer(null);
    setShowNotUsefulDetails(false);
    setSelectedReasons([]);
    setNote("");
    setAck(undefined);
    setFailure(undefined);
    if (!ready || !outputId.trim()) return;
    let live = true;
    void callCapability<{ prompt: FeedbackPromptOffer | null }>("copilot.feedbackRequest.next", {
      outputId,
      ...(outputKind ? { outputKind } : {}),
      ...(featureId ? { featureId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(skillId ? { skillId } : {}),
      ...(releaseId ? { releaseId } : {}),
    })
      .then((res) => {
        if (live && mountedRef.current && generationRef.current === gen && res?.prompt) {
          setOffer(res.prompt);
        }
      })
      .catch(() => {
        // Non-fatal: never interrupt the person if prompt lookup cannot run.
      });
    return () => {
      live = false;
    };
  }, [ready, outputId, outputKind, featureId, taskId, skillId, releaseId]);

  useEffect(() => {
    if (!outputId.trim()) return;
    const onSubmitted = (event: Event) => {
      const detail = (event as CustomEvent<{ outputId?: string }>).detail;
      if (detail?.outputId === outputId && !showNotUsefulDetails) {
        setOffer(null);
      }
    };
    window.addEventListener(AI_FEEDBACK_SUBMITTED_EVENT, onSubmitted);
    return () => window.removeEventListener(AI_FEEDBACK_SUBMITTED_EVENT, onSubmitted);
  }, [outputId, showNotUsefulDetails]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      busyRef.current = false;
      if (fadeTimerRef.current !== undefined) {
        window.clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = undefined;
      }
    };
  }, []);

  function finishWithAck(gen: number) {
    if (!mountedRef.current || generationRef.current !== gen) return;
    setOffer(null);
    setShowNotUsefulDetails(false);
    setSelectedReasons([]);
    setNote("");
    setAck(t("workspace.feedback.thanks"));
    if (fadeTimerRef.current !== undefined) window.clearTimeout(fadeTimerRef.current);
    fadeTimerRef.current = window.setTimeout(() => {
      if (!mountedRef.current || generationRef.current !== gen) return;
      setAck(undefined);
      fadeTimerRef.current = undefined;
    }, 3500);
  }

  if (!ready || (!offer && !ack)) return null;

  if (!offer && ack) {
    return (
      <div
        className={`ow-fb-req-bar${className ? ` ${className}` : ""}`}
        role="status"
        aria-live="polite"
        data-testid="ai-feedback-request-ack"
      >
        <span className="ow-fb-ack">{ack}</span>
      </div>
    );
  }

  if (!offer) return null;

  const endDate = displayDate(offer.endsAt, locale, { day: "numeric", month: "long" });
  const defaultServerQuestion = `${offer.askerLabel} is asking for feedback on ${offer.targetLabel}. How was this output?`;
  const questionText = offer.question.trim();
  const prefix = t("workspace.feedback.requestPrefix", {
    asker: embedded(offer.askerLabel),
    target: embedded(offer.targetLabel),
    until: endDate,
  });
  const promptLine = !questionText || questionText === defaultServerQuestion
    ? `${prefix} ${t("workspace.feedback.requestDefaultQuestion")}`
    : `${prefix} ${embedded(questionText)}`;

  async function submitVerdict(verdict: "good" | "bad", includeDetails: boolean) {
    if (!offer || busyRef.current) return;
    const gen = generationRef.current;
    const requestId = offer.requestId;
    const trimmedNote = includeDetails ? note.trim() : "";
    const reasons = includeDetails ? selectedReasons : [];
    busyRef.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await callCapability<FeedbackRecord>("copilot.feedback.submit", {
        outputId,
        ...(outputKind ? { outputKind } : {}),
        level: 3,
        channel: "page",
        verdict,
        ...(reasons.length > 0 ? { reasons } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
        requestId,
      });
      finishWithAck(gen);
    } catch (err) {
      if (mountedRef.current && generationRef.current === gen) {
        setFailure(errorText(err));
      }
    } finally {
      if (mountedRef.current && generationRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  async function dismiss() {
    if (!offer || busyRef.current) return;
    const gen = generationRef.current;
    const requestId = offer.requestId;
    busyRef.current = true;
    setBusy(true);
    try {
      await callCapability("copilot.feedbackRequest.dismiss", {
        requestId,
        outputId,
      });
    } catch {
      // Disappear silently even if the request already ended.
    } finally {
      if (mountedRef.current && generationRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
        setOffer(null);
        setShowNotUsefulDetails(false);
      }
    }
  }

  const toggleReason = (reason: FeedbackReason) => {
    setSelectedReasons((prev) => (prev.includes(reason) ? prev.filter((item) => item !== reason) : [...prev, reason]));
  };

  return (
    <div
      className={`ow-fb-req-bar${className ? ` ${className}` : ""}`}
      role="region"
      aria-label={t("workspace.feedback.requestRegion")}
      data-testid="ai-feedback-request-bar"
      data-request-id={offer.requestId}
      data-output-id={outputId}
    >
      <div className="ow-fb-req-line">
        <span className="ow-fb-req-text">{promptLine}</span>
        {!showNotUsefulDetails && (
          <div className="ow-fb-req-actions">
            <button
              type="button"
              className="ow-fb-req-btn"
              disabled={busy}
              data-testid="ai-feedback-request-useful"
              onClick={() => void submitVerdict("good", false)}
            >
              {t("workspace.feedback.useful")}
            </button>
            <button
              type="button"
              className="ow-fb-req-btn"
              disabled={busy}
              data-testid="ai-feedback-request-not-useful"
              onClick={() => {
                setFailure(undefined);
                setShowNotUsefulDetails(true);
              }}
            >
              {t("workspace.feedback.notUseful")}
            </button>
            <button
              type="button"
              className="ow-fb-req-close"
              disabled={busy}
              aria-label={t("workspace.feedback.dismiss")}
              title={t("workspace.feedback.dismiss")}
              data-testid="ai-feedback-request-dismiss"
              onClick={() => void dismiss()}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {showNotUsefulDetails && (
        <div className="ow-fb-panel" role="group" aria-label={t("workspace.feedback.reasonsTitle")}>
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
              onKeyDown={(event) => {
                if (event.key === "Enter" && !composing(event)) {
                  event.preventDefault();
                  void submitVerdict("bad", true);
                }
              }}
            />
            <button
              type="button"
              className="ow-fb-submit"
              disabled={busy}
              onClick={() => void submitVerdict("bad", true)}
            >
              {t("workspace.feedback.submitDetails")}
            </button>
            <button
              type="button"
              className="ow-fb-dismiss"
              disabled={busy}
              onClick={() => void submitVerdict("bad", false)}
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
