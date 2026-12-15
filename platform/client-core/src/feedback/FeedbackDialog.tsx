import { SelectControl } from "../ui/Select";
import { useEffect, useId, useRef, useState, type FormEvent, type PointerEvent } from "react";
import {
  labelsForFeedbackCategory,
  PRODUCT_FEEDBACK_CAPABILITIES,
  PRODUCT_FEEDBACK_CATEGORIES,
  PRODUCT_FEEDBACK_DESCRIPTION_MAX,
  PRODUCT_FEEDBACK_SUMMARY_MAX,
  sanitizeFeedbackPagePath,
  type ProductFeedbackCategory,
  type ProductFeedbackIssue,
} from "@open-workspace/core/product-feedback";
import { callCapability } from "../capabilities";
import { useLocale, useT } from "../i18n";
import { errorText } from "../shell";
import { CircleCheckBig, Highlighter, MessageSquarePlus, RotateCcw, ShieldCheck, Square, Undo2, X } from "../ui/icons";
import {
  captureViewportToCanvas,
  FEEDBACK_CANVAS_HEIGHT,
  FEEDBACK_CANVAS_WIDTH,
  renderSnapshotWithAnnotations,
  type FeedbackAnnotation,
} from "./capture";
import "./feedback.css";

/*
 * Lazy-loaded GM3 "Send feedback" modal with editable screenshot canvas & zero-PII privacy preview
 * (BP82; RD.3, RDY-BP-003, RDY-BP-AT-02).
 */

export default function FeedbackDialog({
  pagePath,
  onClose,
}: {
  pagePath: string;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const categoryId = useId();
  const summaryId = useId();
  const descId = useId();

  const sanitizedPath = sanitizeFeedbackPagePath(pagePath);
  const [category, setCategory] = useState<ProductFeedbackCategory>("bug");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [includeScreenshot, setIncludeScreenshot] = useState(true);
  const [includeReporter, setIncludeReporter] = useState(false);
  const [tool, setTool] = useState<"redact" | "highlight">("redact");
  const [annotations, setAnnotations] = useState<FeedbackAnnotation[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<ProductFeedbackIssue | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef<{ startX: number; startY: number } | null>(null);
  const summaryInputRef = useRef<HTMLInputElement>(null);

  const screenshotEdited = annotations.length > 0;
  const labels = labelsForFeedbackCategory(category);
  const viewport = typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}` : "unknown";
  const theme = typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light";

  // Capture live viewport snapshot once when the dialog opens.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || baseRef.current) return;
    baseRef.current = captureViewportToCanvas(canvas, sanitizedPath);
  }, [sanitizedPath]);

  // Redraw when toggling screenshot visibility back on or when annotations change.
  useEffect(() => {
    if (!includeScreenshot) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!baseRef.current) {
      baseRef.current = captureViewportToCanvas(canvas, sanitizedPath);
    }
    renderSnapshotWithAnnotations(canvas, baseRef.current, annotations);
  }, [includeScreenshot, annotations, sanitizedPath]);

  useEffect(() => {
    summaryInputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  function canvasPoint(event: PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
    const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
    return { x, y };
  }

  function handlePointerDown(event: PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture?.(event.pointerId);
    const point = canvasPoint(event);
    drawingRef.current = { startX: point.x, startY: point.y };
    renderSnapshotWithAnnotations(canvas, baseRef.current, annotations, {
      tool,
      x: point.x,
      y: point.y,
      w: 24,
      h: 24,
    });
  }

  function handlePointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const start = drawingRef.current;
    const canvas = canvasRef.current;
    if (!start || !canvas) return;
    const point = canvasPoint(event);
    renderSnapshotWithAnnotations(canvas, baseRef.current, annotations, {
      tool,
      x: start.startX,
      y: start.startY,
      w: point.x - start.startX,
      h: point.y - start.startY,
    });
  }

  function finishStroke(event: PointerEvent<HTMLCanvasElement>) {
    const start = drawingRef.current;
    const canvas = canvasRef.current;
    if (!start || !canvas) return;
    drawingRef.current = null;
    try {
      canvas.releasePointerCapture?.(event.pointerId);
    } catch { /* ignore */ }
    const point = canvasPoint(event);
    const dx = point.x - start.startX;
    const dy = point.y - start.startY;
    const next: FeedbackAnnotation = {
      tool,
      x: start.startX,
      y: start.startY,
      w: Math.abs(dx) < 8 ? 48 : dx,
      h: Math.abs(dy) < 8 ? 28 : dy,
    };
    setAnnotations((prev) => [...prev, next]);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const trimmedSummary = summary.trim();
    const trimmedDesc = description.trim();
    if (!trimmedSummary || !trimmedDesc) {
      setError(t("workspace.productFeedback.requiredFields"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      let screenshotDataUrl: string | undefined;
      if (includeScreenshot && canvasRef.current) {
        screenshotDataUrl = canvasRef.current.toDataURL("image/png");
      }
      const result = await callCapability<ProductFeedbackIssue>(PRODUCT_FEEDBACK_CAPABILITIES.submit, {
        category,
        summary: trimmedSummary,
        description: trimmedDesc,
        pagePath: sanitizedPath,
        ...(screenshotDataUrl ? { screenshotDataUrl, screenshotEdited } : {}),
        includeReporter,
        clientInfo: { viewport, locale, theme },
      });
      setCreated(result);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="ow-fb-backdrop"
      data-feedback-dialog="true"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="ow-fb-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="product-feedback-dialog"
      >
        <header className="ow-fb-header">
          <div className="ow-fb-title-wrap">
            <span className="ow-fb-title-icon" aria-hidden="true">
              <MessageSquarePlus size={20}/>
            </span>
            <h2 id={titleId}>{t("workspace.productFeedback.title")}</h2>
          </div>
          <button
            type="button"
            className="ow-fb-close"
            aria-label={t("workspace.close")}
            title={t("workspace.close")}
            onClick={onClose}
          >
            <X size={20}/>
          </button>
        </header>

        {created ? (
          <>
            <div className="ow-fb-body">
              <div className="ow-fb-confirm" data-testid="feedback-confirmation">
                <div className="ow-fb-confirm-head">
                  <CircleCheckBig size={24}/>
                  <strong>{t("workspace.productFeedback.sentTitle")}</strong>
                </div>
                <p className="ow-fb-lead">{t("workspace.productFeedback.sentLead")}</p>
                <div className="ow-fb-labels">
                  <span className="ow-fb-badge" data-testid="feedback-created-id">{created.id}</span>
                  {created.labels.map((label) => (
                    <span key={label} className="ow-fb-badge" data-testid={`feedback-label-${label}`}>
                      {label}
                    </span>
                  ))}
                </div>
                <p className="ow-fb-lead">
                  {created.reporterIncluded
                    ? t("workspace.productFeedback.sentWithReporter")
                    : t("workspace.productFeedback.sentAnonymous")}
                </p>
              </div>
            </div>
            <footer className="ow-fb-footer">
              <button type="button" className="ow-fb-btn primary" onClick={onClose}>
                {t("workspace.close")}
              </button>
            </footer>
          </>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} style={{ display: "contents" }}>
            <div className="ow-fb-body">
              <p className="ow-fb-lead">{t("workspace.productFeedback.lead")}</p>

              <div className="ow-fb-row">
                <div className="ow-fb-field">
                  <label htmlFor={categoryId}>{t("workspace.productFeedback.category")}</label>
                  <SelectControl
                    id={categoryId}
                    className="ow-fb-select"
                    value={category}
                    onChange={(event) => setCategory(event.target.value as ProductFeedbackCategory)}
                    data-testid="feedback-category"
                  >
                    {PRODUCT_FEEDBACK_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {t(`workspace.productFeedback.category.${cat}`)}
                      </option>
                    ))}
                  </SelectControl>
                </div>
                <div className="ow-fb-field">
                  <label htmlFor={summaryId}>{t("workspace.productFeedback.summary")}</label>
                  <input
                    ref={summaryInputRef}
                    id={summaryId}
                    type="text"
                    className="ow-fb-input"
                    maxLength={PRODUCT_FEEDBACK_SUMMARY_MAX}
                    placeholder={t("workspace.productFeedback.summaryPlaceholder")}
                    value={summary}
                    onChange={(event) => setSummary(event.target.value)}
                    required
                    data-testid="feedback-summary"
                  />
                </div>
              </div>

              <div className="ow-fb-field">
                <label htmlFor={descId}>{t("workspace.productFeedback.description")}</label>
                <textarea
                  id={descId}
                  className="ow-fb-textarea"
                  maxLength={PRODUCT_FEEDBACK_DESCRIPTION_MAX}
                  placeholder={t("workspace.productFeedback.descriptionPlaceholder")}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  required
                  data-testid="feedback-description"
                />
              </div>

              <section className="ow-fb-screenshot-card" aria-label={t("workspace.productFeedback.screenshotSection")}>
                <div className="ow-fb-screenshot-head">
                  <label className="ow-fb-checkbox">
                    <input
                      type="checkbox"
                      checked={includeScreenshot}
                      onChange={(event) => setIncludeScreenshot(event.target.checked)}
                      data-testid="feedback-include-screenshot"
                    />
                    <span>{t("workspace.productFeedback.includeScreenshot")}</span>
                  </label>
                  {includeScreenshot && (
                    <div className="ow-fb-tools" role="toolbar" aria-label={t("workspace.productFeedback.editorTools")}>
                      <button
                        type="button"
                        className={`ow-fb-tool ${tool === "redact" ? "active" : ""}`}
                        aria-pressed={tool === "redact"}
                        onClick={() => setTool("redact")}
                        data-testid="feedback-tool-redact"
                      >
                        <Square size={14}/>
                        <span>{t("workspace.productFeedback.toolRedact")}</span>
                      </button>
                      <button
                        type="button"
                        className={`ow-fb-tool ${tool === "highlight" ? "active" : ""}`}
                        aria-pressed={tool === "highlight"}
                        onClick={() => setTool("highlight")}
                        data-testid="feedback-tool-highlight"
                      >
                        <Highlighter size={14}/>
                        <span>{t("workspace.productFeedback.toolHighlight")}</span>
                      </button>
                      <button
                        type="button"
                        className="ow-fb-tool"
                        disabled={annotations.length === 0}
                        onClick={() => setAnnotations((prev) => prev.slice(0, -1))}
                        data-testid="feedback-canvas-undo"
                      >
                        <Undo2 size={14}/>
                        <span>{t("workspace.productFeedback.undo")}</span>
                      </button>
                      <button
                        type="button"
                        className="ow-fb-tool"
                        disabled={annotations.length === 0}
                        onClick={() => setAnnotations([])}
                        data-testid="feedback-canvas-reset"
                      >
                        <RotateCcw size={14}/>
                        <span>{t("workspace.productFeedback.reset")}</span>
                      </button>
                    </div>
                  )}
                </div>

                {includeScreenshot && (
                  <>
                    <div className="ow-fb-canvas-wrap">
                      <canvas
                        ref={canvasRef}
                        className="ow-fb-canvas"
                        width={FEEDBACK_CANVAS_WIDTH}
                        height={FEEDBACK_CANVAS_HEIGHT}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={finishStroke}
                        onPointerCancel={finishStroke}
                        data-testid="feedback-canvas"
                      />
                    </div>
                    <div className="ow-fb-canvas-hint">
                      <span>{t("workspace.productFeedback.canvasHint")}</span>
                      {screenshotEdited && (
                        <span className="ow-fb-badge" data-testid="feedback-screenshot-edited-badge">
                          {t("workspace.productFeedback.screenshotEditedBadge")}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </section>

              <label className="ow-fb-checkbox">
                <input
                  type="checkbox"
                  checked={includeReporter}
                  onChange={(event) => setIncludeReporter(event.target.checked)}
                  data-testid="feedback-include-reporter"
                />
                <span>{t("workspace.productFeedback.includeReporter")}</span>
              </label>

              <details className="ow-fb-privacy" data-testid="feedback-privacy-summary">
                <summary>
                  <ShieldCheck size={16}/>
                  <span>{t("workspace.productFeedback.whatWillBeSent")}</span>
                </summary>
                <ul className="ow-fb-privacy-list">
                  <li>
                    <span>{t("workspace.productFeedback.privacyLabels")}</span>
                    <code>{labels.join(", ")}</code>
                  </li>
                  <li>
                    <span>{t("workspace.productFeedback.privacyRoute")}</span>
                    <code>{sanitizedPath}</code>
                  </li>
                  <li>
                    <span>{t("workspace.productFeedback.privacyScreenshot")}</span>
                    <code>
                      {!includeScreenshot
                        ? t("workspace.productFeedback.privacyScreenshotOff")
                        : screenshotEdited
                          ? t("workspace.productFeedback.privacyScreenshotEdited")
                          : t("workspace.productFeedback.privacyScreenshotOn")}
                    </code>
                  </li>
                  <li>
                    <span>{t("workspace.productFeedback.privacyDisplay")}</span>
                    <code>{`${viewport} · ${locale} · ${theme}`}</code>
                  </li>
                  <li>
                    <span>{t("workspace.productFeedback.privacyPersonalData")}</span>
                    <strong data-testid="feedback-privacy-personal-value">
                      {includeReporter
                        ? t("workspace.productFeedback.privacyPersonalOptIn")
                        : t("workspace.productFeedback.privacyPersonalNone")}
                    </strong>
                  </li>
                </ul>
              </details>

              {error && <p className="ow-fb-error" role="alert">{error}</p>}
            </div>

            <footer className="ow-fb-footer">
              <button type="button" className="ow-fb-btn" onClick={onClose}>
                {t("workspace.cancel")}
              </button>
              <button
                type="submit"
                className="ow-fb-btn primary"
                disabled={submitting || !summary.trim() || !description.trim()}
                data-testid="feedback-submit"
              >
                {submitting ? t("workspace.productFeedback.sending") : t("workspace.productFeedback.submit")}
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}
