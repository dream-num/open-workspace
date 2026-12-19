import { useEffect, useId, useState, type FormEvent } from "react";
import { stepName } from "./Chart";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Clock3, ExternalLink, Globe } from "@open-workspace/client-core/ui/icons";
import { STAGE_TIME_CLASSES, type StageTimeClass } from "@open-workspace/core/outcomes-stages";
import {
  AUTOMATION_TRACE_CAPABILITIES,
  type TraceSummaryEntry,
  type UnifiedTraceTimeline,
} from "@open-workspace/core/trace-propagation";
import { DriverHandoverCard } from "./DriverHandoverCard";
import { outsideRecordAnchorHref } from "./knowledge-navigation";

function formatMs(ms: number | undefined): string {
  const value = ms ?? 0;
  if (value >= 3_600_000) return `${(value / 3_600_000).toFixed(1)}h`;
  if (value >= 60_000) return `${(value / 60_000).toFixed(1)}m`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value)}ms`;
}

export interface TraceTimelinePanelProps {
  initialTraceId?: string;
  initialCorrelationId?: string;
  flowRunId?: string;
  decisionId?: string;
  compact?: boolean;
}

/*
 * GM3 Unified Distributed Trace Timeline (BP78 Part Y.1, Y.4, Y.5; XSY-BP-001, XSY-BP-AT-01).
 * Shows W3C `traceparent`, chronological hops across flow steps and outside HTTP/MCP/A2A/CloudEvents
 * requests sharing the same `traceId`, separated Y.2 stage-time badges, clickable `outsideRecord`
 * ExternalRecordReference chips ("Status as of <time>, from <system>"), and Y.5 Declared Driver cards.
 * 100% model-free (Part P.3).
 */
export function TraceTimelinePanel({
  initialTraceId,
  initialCorrelationId,
  flowRunId,
  decisionId,
  compact,
}: TraceTimelinePanelProps) {
  const t = useT();
  const locale = useLocale();
  const searchId = useId();
  const [traces, setTraces] = useState<TraceSummaryEntry[]>([]);
  const [selectedTraceId, setSelectedTraceId] = useState(initialTraceId ?? "");
  const [selectedCorrelationId, setSelectedCorrelationId] = useState(initialCorrelationId ?? "");
  const [queryText, setQueryText] = useState(initialTraceId ?? initialCorrelationId ?? "");
  const [timeline, setTimeline] = useState<UnifiedTraceTimeline>();
  const [loadingList, setLoadingList] = useState(false);
  const [loadingTimeline, setLoadingTimeline] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setSelectedTraceId(initialTraceId ?? "");
    setSelectedCorrelationId(initialCorrelationId ?? "");
    if (initialTraceId || initialCorrelationId) {
      setQueryText(initialTraceId ?? initialCorrelationId ?? "");
    }
  }, [initialTraceId, initialCorrelationId]);

  // Load recent rights-filtered traces when not pinned to one run/decision.
  useEffect(() => {
    if (flowRunId || decisionId) return;
    let active = true;
    setLoadingList(true);
    void callCapability<{ traces: TraceSummaryEntry[] }>(AUTOMATION_TRACE_CAPABILITIES.list, { limit: 30 })
      .then((res) => {
        if (!active) return;
        setTraces(res.traces);
        if (!initialTraceId && !initialCorrelationId && res.traces[0]) {
          setSelectedTraceId((prev) => prev || res.traces[0].traceId);
        }
      })
      .catch((err) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => { active = false; };
  }, [flowRunId, decisionId, initialTraceId, initialCorrelationId]);

  // Load unified timeline whenever active selector changes.
  useEffect(() => {
    const payload: Record<string, unknown> = {};
    if (selectedTraceId) payload.traceId = selectedTraceId;
    else if (selectedCorrelationId) payload.correlationId = selectedCorrelationId;
    else if (flowRunId) payload.flowRunId = flowRunId;
    else if (decisionId) payload.decisionId = decisionId;
    else {
      setTimeline(undefined);
      return;
    }

    let active = true;
    setLoadingTimeline(true);
    setError("");
    void callCapability<UnifiedTraceTimeline>(AUTOMATION_TRACE_CAPABILITIES.timeline, payload)
      .then((res) => {
        if (active) setTimeline(res);
      })
      .catch((err) => {
        if (active) {
          setTimeline(undefined);
          setError(errorText(err));
        }
      })
      .finally(() => {
        if (active) setLoadingTimeline(false);
      });
    return () => { active = false; };
  }, [selectedTraceId, selectedCorrelationId, flowRunId, decisionId]);

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = queryText.trim();
    if (!cleaned) return;
    if (/^[0-9a-f]{32}$/.test(cleaned)) {
      setSelectedCorrelationId("");
      setSelectedTraceId(cleaned);
    } else if (/^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.test(cleaned)) {
      const tid = cleaned.split("-")[1];
      setSelectedCorrelationId("");
      setSelectedTraceId(tid);
    } else {
      setSelectedTraceId("");
      setSelectedCorrelationId(cleaned);
    }
  };

  return (
    <section className={`fl-trace-panel ${compact ? "compact" : ""}`} data-testid="unified-trace-timeline">
      <div className="fl-stages-head">
        <div>
          <h2>{t("flows.trace.heading")}</h2>
          <p className="fl-field-hint">{t("flows.trace.lead")}</p>
        </div>
      </div>

      {!flowRunId && !decisionId && (
        <form className="fl-trace-search" onSubmit={submitSearch}>
          <label htmlFor={searchId} className="sr-only">{t("flows.trace.searchLabel")}</label>
          <input
            id={searchId}
            value={queryText}
            placeholder={t("flows.trace.searchPlaceholder")}
            onChange={(e) => setQueryText(e.target.value)}
            data-testid="trace-search-input"
          />
          <button type="submit" className="fl-button primary" data-testid="trace-search-submit">
            {t("flows.trace.searchButton")}
          </button>
        </form>
      )}

      {!flowRunId && !decisionId && traces.length > 0 && (
        <div className="fl-trace-list" role="list" aria-label={t("flows.trace.recentList")} data-testid="trace-recent-list">
          {traces.map((entry) => (
            <button
              key={entry.traceId}
              type="button"
              className={`fl-trace-list-item ${timeline?.traceId === entry.traceId ? "active" : ""}`}
              onClick={() => {
                setSelectedCorrelationId("");
                setSelectedTraceId(entry.traceId);
                setQueryText(entry.traceId);
              }}
              data-testid={`trace-list-item-${entry.traceId}`}
            >
              <code className="fl-wh-mono">{entry.traceId.slice(0, 12)}</code>
              <span className={`fl-badge ${entry.status === "error" ? "failed" : "done"}`}>
                {t(`flows.trace.status.${entry.status}`)}
              </span>
              <span className="fl-field-hint">
                {t("flows.trace.hopCount", { count: String(entry.spanCount) })} · {formatMs(entry.totalDurationMs)}
              </span>
            </button>
          ))}
        </div>
      )}

      {error && <p className="fl-error" role="alert">{error}</p>}
      {(loadingList || loadingTimeline) && <LoadingBar label={t("flows.trace.loading")}/>}

      {!loadingTimeline && !timeline && !error && (
        <p className="fl-empty">{t("flows.trace.empty")}</p>
      )}

      {!loadingTimeline && timeline && (
        <div className="fl-trace-body">
          <div className="fl-trace-header-card">
            <div className="fl-trace-id-row">
              <span className="fl-field-hint">{t("flows.trace.traceparentLabel")}</span>
              <code className="fl-wh-mono fl-trace-code" data-testid="trace-traceparent-badge">
                {timeline.traceparent}
              </code>
            </div>
            <div className="fl-stage-pills">
              <span className="fl-badge" data-testid="trace-total-hops">
                {t("flows.trace.hopCount", { count: String(timeline.summary.totalSpans) })}
              </span>
              <span className="fl-badge">
                <Clock3 size={14} />
                {formatMs(timeline.summary.totalDurationMs)}
              </span>
              {timeline.correlationIds.map((cid) => (
                <span key={cid} className="fl-badge" data-testid="trace-correlation-badge">
                  {t("flows.trace.correlationChip", { id: cid })}
                </span>
              ))}
              {timeline.summary.redactedSpanCount > 0 && (
                <span className="fl-badge fl-badge-unknown" data-testid="trace-redacted-badge">
                  {t("flows.trace.redactedCount", { count: String(timeline.summary.redactedSpanCount) })}
                </span>
              )}
            </div>
          </div>

          {/* Separated Y.2 Stage-Time Badges */}
          <div className="fl-trace-stages" data-testid="trace-stage-badges">
            <h3>{t("flows.trace.stageBreakdown")}</h3>
            <div className="fl-stage-pills">
              {STAGE_TIME_CLASSES.map((cls: StageTimeClass) => {
                const bucket = timeline.summary.byStageTimeClass.find((b) => b.stageTimeClass === cls);
                if (!bucket || (bucket.count === 0 && bucket.totalDurationMs === 0)) return null;
                return (
                  <span
                    key={cls}
                    className="fl-stage-legend-item fl-badge"
                    data-testid={`trace-stage-badge-${cls}`}
                    data-stage-time-class={cls}
                  >
                    <i className={`fl-stage-dot fl-stage-${cls}`} aria-hidden />
                    <span>{t(`flows.stages.class.${cls}`)}</span>
                    <strong>{formatMs(bucket.totalDurationMs)}</strong>
                  </span>
                );
              })}
            </div>
          </div>

          {/* Y.5 Declared Process Drivers & Handovers */}
          {timeline.drivers.length > 0 && (
            <div className="fl-trace-section" data-testid="trace-drivers-section">
              <h3>{t("flows.trace.driversHeading")}</h3>
              <div className="fl-driver-grid">
                {timeline.drivers.map((drv) => (
                  <DriverHandoverCard key={drv.id} driver={drv} />
                ))}
              </div>
            </div>
          )}

          {/* Y.4 Touched External Record References (clickable `outsideRecord` anchors!) */}
          {timeline.externalReferences.length > 0 && (
            <div className="fl-trace-section" data-testid="trace-external-refs">
              <h3>{t("flows.trace.externalRefsHeading")}</h3>
              <div className="fl-extref-chips">
                {timeline.externalReferences.map((ref) => {
                  const anchorUrl = outsideRecordAnchorHref({
                    kind: "outsideRecord",
                    connectionId: ref.connectionId,
                    recordId: ref.recordId,
                    ...(ref.field ? { field: ref.field } : {}),
                  });
                  return (
                    <a
                      key={ref.id}
                      href={anchorUrl}
                      className="fl-extref-chip"
                      data-testid="trace-external-ref-link"
                      data-record-id={ref.recordId}
                    >
                      <Globe size={16} />
                      <span className="fl-extref-chip-label">{ref.displayLabel}</span>
                      <span className="fl-extref-chip-status">{ref.statusAsOfText}</span>
                      <ExternalLink size={14} />
                    </a>
                  );
                })}
              </div>
            </div>
          )}

          {/* Chronological Hops */}
          <div className="fl-trace-section" data-testid="trace-hop-list">
            <h3>{t("flows.trace.hopsHeading")}</h3>
            {timeline.spans.length === 0 ? (
              <p className="fl-empty">{t("flows.trace.noHops")}</p>
            ) : (
              <ol className="fl-trace-hops">
                {timeline.spans.map((span) => {
                  const extRef = span.externalRecord;
                  const extHref = extRef?.connectionId && extRef?.recordId
                    ? outsideRecordAnchorHref({
                        kind: "outsideRecord",
                        connectionId: extRef.connectionId,
                        recordId: extRef.recordId,
                      })
                    : undefined;
                  return (
                    <li
                      key={span.id}
                      className={`fl-trace-hop ${span.status}`}
                      data-testid="trace-hop-item"
                      data-trace-id={span.traceId}
                      data-channel={span.channel}
                    >
                      <div className="fl-trace-hop-head">
                        <span className="fl-badge">{t(`flows.trace.direction.${span.direction}`)}</span>
                        <span className="fl-badge">{t(`flows.trace.channel.${span.channel}`)}</span>
                        <strong>{span.operationName.startsWith("flow.run.started:") ? t("flows.trace.started")
                          : span.channel === "flow" && span.operationName.includes(":") ? stepName(span.operationName, t) : span.operationName}</strong>
                        <span className={`fl-badge ${span.status === "error" ? "failed" : "done"}`}>
                          {t(`flows.trace.status.${span.status}`)}
                        </span>
                        <span className="fl-field-hint">{formatMs(span.durationMs)}</span>
                      </div>
                      <div className="fl-trace-hop-meta">
                        <code className="fl-wh-mono">{span.traceparent}</code>
                        <span className="fl-field-hint">{formatWhen(span.startedAt, locale)}</span>
                        {span.stageTimeClass && (
                          <span className="fl-stage-legend-item" data-stage-time-class={span.stageTimeClass}>
                            <i className={`fl-stage-dot fl-stage-${span.stageTimeClass}`} aria-hidden />
                            {t(`flows.stages.class.${span.stageTimeClass}`)}
                          </span>
                        )}
                        {span.failureClass && (
                          <span className="fl-badge failed">
                            {t(`flows.stages.failure.${span.failureClass}`)}
                          </span>
                        )}
                        {extRef && extHref && (
                          <a href={extHref} className="fl-extref-inline-link">
                            <Globe size={16} />
                            {extRef.label}
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
