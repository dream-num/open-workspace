import { displayMoney } from "@open-workspace/client-core/localization";
import { useState } from "react";
import type {
  OutsideAgentTelemetrySummary,
  OutsideConnectionHealthView,
} from "@open-workspace/core/outside-health-telemetry";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { RotateCw, TriangleAlert } from "@open-workspace/client-core/ui/icons";
import { useLoaded } from "./api";

/*
 * GM3 Outside Path Health, Per-Connection Circuit Breakers, Stewards & Outside Agent Telemetry
 * (Part Y.6 & Y.7; BP79, XSY-BP-006, XSY-BP-007, XSY-BP-AT-04).
 *
 * Mounted inside Admin › Apps › Connections for flows (`AdminConnections.tsx`).
 * Displays display-only outside contacts with an explicit "Manual contact only — never emailed
 * automatically" notice, and evaluates outside agents strictly on outcomes & feedback without
 * penalizing agents that emit "No internal telemetry".
 */

function formatPercent(rate: number | null): string {
  if (rate === null) return "—";
  return `${Math.round(rate * 1000) / 10}%`;
}

export function ConnectionHealthPanel({ onMutated }: { onMutated?: () => void }) {
  const t = useT();
  const health = useLoaded(
    () => callCapability<{ connections: OutsideConnectionHealthView[] }>("automation.health.list", {}),
    [],
  );
  const telemetry = useLoaded(
    () => callCapability<OutsideAgentTelemetrySummary>("automation.outsideAgents.telemetry.summary", {}),
    [],
  );
  const [probingId, setProbingId] = useState<string>();
  const [resettingId, setResettingId] = useState<string>();
  const [feedback, setFeedback] = useState("");
  const [problem, setProblem] = useState("");

  const reloadAll = () => {
    void health.reload();
    void telemetry.reload();
    onMutated?.();
  };

  const probeNow = async (item: OutsideConnectionHealthView) => {
    setProbingId(item.connectionId);
    setProblem("");
    setFeedback("");
    try {
      const res = await callCapability<{
        ok: boolean;
        resumedRunsCount: number;
        health: OutsideConnectionHealthView;
        error?: string;
      }>("automation.health.probe", { connectionId: item.connectionId, force: true });
      if (res.ok) {
        setFeedback(t("flows.health.probeRecovered", {
          name: item.connectionName ?? item.connectionId,
          resumed: String(res.resumedRunsCount),
        }));
      } else {
        setProblem(res.error ?? t("flows.health.probeFailed", { name: item.connectionName ?? item.connectionId }));
      }
      reloadAll();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setProbingId(undefined);
    }
  };

  const resetBreaker = async (item: OutsideConnectionHealthView) => {
    setResettingId(item.connectionId);
    setProblem("");
    setFeedback("");
    try {
      const res = await callCapability<{ resumedRunsCount: number }>("automation.health.resetBreaker", {
        connectionId: item.connectionId,
      });
      setFeedback(t("flows.health.resetDone", {
        name: item.connectionName ?? item.connectionId,
        resumed: String(res.resumedRunsCount),
      }));
      reloadAll();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setResettingId(undefined);
    }
  };

  const healthList = health.value?.connections ?? [];
  const agents = telemetry.value?.agents ?? [];

  return (
    <div className="fl-health-panel fl-admin-section" data-testid="connection-health-panel">
      <div className="fl-conn-heading">
        <div>
          <h2 id="fl-health-heading">{t("flows.health.heading")}</h2>
          <p className="ad-lead">{t("flows.health.lead")}</p>
        </div>
        <button type="button" className="ad-button" onClick={reloadAll}>
          <RotateCw size={16} />
          {t("flows.activity.refresh")}
        </button>
      </div>

      {feedback && <p className="fl-health-notice" role="status">{feedback}</p>}
      {problem && <p className="ad-error" role="alert">{problem}</p>}
      {health.error ? <p className="ad-error" role="alert">{errorText(health.error)}</p> : null}

      {!health.value ? (
        !health.error && <LoadingBar label={t("flows.loading")}/>
      ) : !healthList.length ? (
        <p className="ad-message">{t("flows.health.empty")}</p>
      ) : (
        <div className="fl-health-grid" role="list" aria-labelledby="fl-health-heading">
          {healthList.map((item) => {
            const badgeClass = item.breakerState === "open"
              ? "fl-health-badge open"
              : item.breakerState === "half_open"
                ? "fl-health-badge half-open"
                : "fl-health-badge closed";
            const stewardNames = (item.stewards ?? []).map((s) => s.name || s.userId);
            return (
              <article
                key={item.connectionId}
                className="fl-health-card"
                role="listitem"
                data-testid={`health-card-${item.connectionId}`}
              >
                <div className="fl-health-card-head">
                  <div>
                    <strong>{item.connectionName ?? item.connectionId}</strong>
                    <span className="fl-conn-sub"><code className="ad-code">{item.connectionId}</code></span>
                    {item.activeIncidentId && (
                      <span className="fl-conn-sub">
                        <a href={`#/admin/p/console.alerts?incident=${encodeURIComponent(item.activeIncidentId)}`}>
                          {t("flows.health.incidentLink", { id: item.activeIncidentId.slice(0, 8) })}
                        </a>
                      </span>
                    )}
                  </div>
                  <div className="fl-health-card-badges">
                    <span className={badgeClass} data-testid={`breaker-badge-${item.connectionId}`}>
                      {t(`flows.health.breaker.${item.breakerState}`)}
                    </span>
                    <span className="fl-health-held-count" data-testid={`held-runs-${item.connectionId}`}>
                      {t("flows.health.heldCount", { count: String(item.heldRunsCount) })}
                    </span>
                  </div>
                </div>

                <div className="fl-health-card-metrics">
                  <div>
                    <span className="fl-health-metric-label">{t("flows.health.breakerCol")}</span>
                    <div>
                      {t("flows.health.consecutiveFailures", {
                        count: String(item.consecutiveFailures),
                        threshold: String(item.failureThreshold),
                      })}
                    </div>
                  </div>
                  <div>
                    <span className="fl-health-metric-label">{t("flows.health.metricsCol")}</span>
                    <div>{t("flows.health.errorRate", { percent: formatPercent(item.errorRate) })}</div>
                    <span className="fl-conn-sub">
                      {item.averageLatencyMs !== null
                        ? t("flows.health.latencyMs", { ms: String(item.averageLatencyMs) })
                        : t("flows.health.latencyNone")}
                    </span>
                  </div>
                  <div>
                    <span className="fl-health-metric-label">{t("flows.health.signalsCol")}</span>
                    {item.credentialIssueKind !== "none" ? (
                      <span className="fl-health-cred-alert" role="status">
                        <TriangleAlert size={14} />
                        {t(`flows.health.cred.${item.credentialIssueKind}`)}
                      </span>
                    ) : (
                      <span className="fl-conn-sub">{t("flows.health.cred.none")}</span>
                    )}
                    {item.overdueCallbackCount > 0 && (
                      <span className="fl-conn-sub">
                        {t("flows.health.overdueCallbacks", { count: String(item.overdueCallbackCount) })}
                      </span>
                    )}
                    {item.syncLagMs !== undefined && (
                      <span className="fl-conn-sub">
                        {t("flows.health.syncLag", { ms: String(item.syncLagMs) })}
                      </span>
                    )}
                    {item.lastError && <span className="fl-conn-sub fl-health-error-text">{item.lastError}</span>}
                  </div>
                  <div>
                    <span className="fl-health-metric-label">{t("flows.health.stewardsCol")}</span>
                    {stewardNames.length > 0 ? (
                      <div>{stewardNames.join(", ")}</div>
                    ) : (
                      <span className="fl-conn-sub">{t("flows.health.noSteward")}</span>
                    )}
                  </div>
                </div>

                {item.outsideContact ? (
                  <div className="fl-health-contact-card" data-testid={`outside-contact-${item.connectionId}`}>
                    <span className="fl-health-metric-label">{t("flows.health.outsideContactCol")}</span>
                    {item.outsideContact.name && <strong>{item.outsideContact.name}</strong>}
                    {item.outsideContact.email && <span className="fl-conn-sub">{item.outsideContact.email}</span>}
                    {item.outsideContact.note && <span className="fl-conn-sub">{item.outsideContact.note}</span>}
                    <span className="fl-health-manual-note">{t("flows.health.manualContactOnly")}</span>
                  </div>
                ) : null}

                <div className="fl-conn-actions">
                  <button
                    type="button"
                    className="ad-button primary fl-conn-icon-button"
                    disabled={probingId !== undefined || resettingId !== undefined}
                    onClick={() => void probeNow(item)}
                    data-testid={`probe-now-${item.connectionId}`}
                  >
                    <RotateCw size={16} />
                    {probingId === item.connectionId ? t("flows.health.probing") : t("flows.health.probeNow")}
                  </button>
                  {item.breakerState !== "closed" && (
                    <button
                      type="button"
                      className="ad-button fl-conn-icon-button"
                      disabled={probingId !== undefined || resettingId !== undefined}
                      onClick={() => void resetBreaker(item)}
                    >
                      {t("flows.health.resetBreaker")}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div className="fl-health-telemetry-section">
        <h2 id="fl-agent-telemetry-heading">{t("flows.health.telemetryHeading")}</h2>
        <p className="ad-lead">{t("flows.health.telemetryLead")}</p>
        {telemetry.error ? <p className="ad-error" role="alert">{errorText(telemetry.error)}</p> : null}
        {!telemetry.value ? (
          !telemetry.error && <LoadingBar label={t("flows.loading")}/>
        ) : !agents.length ? (
          <p className="ad-message">{t("flows.health.telemetryEmpty")}</p>
        ) : (
          <table className="ad-table fl-conn-table fl-health-table" aria-labelledby="fl-agent-telemetry-heading">
            <thead>
              <tr>
                <th>{t("flows.health.agentCol")}</th>
                <th>{t("flows.health.telemetryCol")}</th>
                <th>{t("flows.health.callsCol")}</th>
                <th>{t("flows.health.outcomesCol")}</th>
                <th>{t("flows.health.feedbackCol")}</th>
                <th>{t("flows.health.usageCol")}</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => (
                <tr key={agent.agentId} data-testid={`agent-telemetry-${agent.agentId}`}>
                  <td>
                    <strong>{agent.agentId}</strong>
                    {agent.modelsSeen.length > 0 && (
                      <span className="fl-conn-sub">{agent.modelsSeen.join(", ")}</span>
                    )}
                  </td>
                  <td>
                    <span
                      className={agent.telemetryLabel === "no internal telemetry" ? "fl-health-chip neutral" : "fl-health-chip otel"}
                      data-testid={`telemetry-chip-${agent.agentId}`}
                    >
                      {agent.telemetryLabel === "no internal telemetry"
                        ? t("flows.health.noInternalTelemetry")
                        : agent.telemetryLabel === "otel_genai"
                          ? t("flows.health.otelGenAi")
                          : t("flows.health.mixedTelemetry")}
                    </span>
                  </td>
                  <td>
                    <div>{t("flows.health.totalCalls", { count: String(agent.totalCalls) })}</div>
                    <span className="fl-conn-sub">
                      {t("flows.health.callBreakdown", {
                        ok: String(agent.okCount),
                        err: String(agent.errorCount),
                        refused: String(agent.refusedCount),
                      })}
                    </span>
                  </td>
                  <td>
                    <div>{t("flows.health.outcomeRate", { percent: formatPercent(agent.outcomeSuccessRate) })}</div>
                    <span className="fl-conn-sub">
                      {t("flows.health.unknownIsolated", { count: String(agent.unknownOutcomesCount) })}
                    </span>
                  </td>
                  <td>
                    <div>{t("flows.health.feedbackRate", { percent: formatPercent(agent.positiveFeedbackRate) })}</div>
                    <span className="fl-conn-sub">
                      {t("flows.health.feedbackCounts", {
                        pos: String(agent.positiveFeedbackCount),
                        neg: String(agent.negativeFeedbackCount),
                      })}
                    </span>
                  </td>
                  <td>
                    {agent.telemetryPresentCount > 0 ? (
                      <div>
                        <span>
                          {t("flows.health.tokensSummary", {
                            input: String(agent.totalInputTokens),
                            output: String(agent.totalOutputTokens),
                          })}
                        </span>
                        {agent.totalCostUsd > 0 && (
                          <span className="fl-conn-sub">{displayMoney(agent.totalCostUsd, "USD", { minimumFractionDigits: 4, maximumFractionDigits: 4 })}</span>
                        )}
                      </div>
                    ) : (
                      <span className="fl-conn-sub">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
