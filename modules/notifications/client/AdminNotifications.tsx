import { useOrganizationAdminLink } from "@open-workspace/client-core/admin";
import { displayDate } from "@open-workspace/client-core/model";
import { attentionKindName } from "@open-workspace/client-core/attention";
import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  ATTENTION_CARDS_SETTING,
  attentionLevels,
  CARD_COLLAPSE_SECONDS_SETTING,
  DEFAULT_CARD_COLLAPSE_SECONDS,
  DEFAULT_P0_DAILY_CAP,
  DEFAULT_P0_ESCALATION_MINUTES,
  formatAttentionKindOverrides,
  KIND_OVERRIDES_SETTING,
  P0_DAILY_CAP_SETTING,
  P0_ESCALATION_MINUTES_SETTING,
  parseAttentionKindOverrides,
  type AttentionKindDeclaration,
  type AttentionKindOverride,
  type AttentionLevel,
  type AttentionMetricsResponse,
  type AttentionP0CapAlertView,
} from "@open-workspace/core/attention";
import { DEFAULT_MENTION_DELAY_SECONDS, MENTION_DELAY_SETTING, MOST_MENTION_DELAY_SECONDS } from "@open-workspace/core/mention";
import { ackP0CapAlert, getAttentionMetrics, listAttentionKinds, listP0CapAlerts, sweepAttention } from "./data";

interface SettingEntry {
  key: string;
  effective: { value?: unknown };
  own?: { version: number; value?: unknown };
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  return `${(min / 60).toFixed(1)}h`;
}

export default function AdminNotifications({ panel }: { panel?: string }) {
  const diagnosticsLink = useOrganizationAdminLink("#/admin/p/notifications.push");
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<Map<string, SettingEntry>>();
  const [kinds, setKinds] = useState<AttentionKindDeclaration[]>([]);
  const [alerts, setAlerts] = useState<AttentionP0CapAlertView[]>([]);
  const [metrics, setMetrics] = useState<AttentionMetricsResponse>();
  const [p0Cap, setP0Cap] = useState(String(DEFAULT_P0_DAILY_CAP));
  const [p0EscMin, setP0EscMin] = useState(String(DEFAULT_P0_ESCALATION_MINUTES));
  const [collapseSec, setCollapseSec] = useState(String(DEFAULT_CARD_COLLAPSE_SECONDS));
  const [mentionDelay, setMentionDelay] = useState(String(DEFAULT_MENTION_DELAY_SECONDS));
  const [cardsOn, setCardsOn] = useState(true);
  /** Whether the organization's settings were read: until then the switch shows no state of theirs and cannot be flipped. */
  const [loaded, setLoaded] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, { level: string; escalationMinutes: string }>>({});
  const [busy, setBusy] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const settingList = await callCapability<SettingEntry[]>("admin.setting.list", { scope: "organization" });
      const byKey = new Map(settingList.map((s) => [s.key, s]));
      setSettings(byKey);

      const capVal = Number(byKey.get(P0_DAILY_CAP_SETTING)?.effective.value ?? DEFAULT_P0_DAILY_CAP);
      const escVal = Number(byKey.get(P0_ESCALATION_MINUTES_SETTING)?.effective.value ?? DEFAULT_P0_ESCALATION_MINUTES);
      const colVal = Number(byKey.get(CARD_COLLAPSE_SECONDS_SETTING)?.effective.value ?? DEFAULT_CARD_COLLAPSE_SECONDS);
      setP0Cap(String(capVal));
      setP0EscMin(String(escVal));
      setCollapseSec(String(colVal));
      setMentionDelay(String(Number(byKey.get(MENTION_DELAY_SETTING)?.effective.value ?? DEFAULT_MENTION_DELAY_SECONDS)));
      setCardsOn(byKey.get(ATTENTION_CARDS_SETTING)?.effective.value !== false);
      setLoaded(true);

      const rawOverrides = byKey.get(KIND_OVERRIDES_SETTING)?.effective.value;
      const parsed = parseAttentionKindOverrides(Array.isArray(rawOverrides) ? rawOverrides as string[] : []);
      const draft: Record<string, { level: string; escalationMinutes: string }> = {};
      for (const [kindId, rule] of parsed.entries()) {
        draft[kindId] = {
          level: rule.level ?? "",
          escalationMinutes: rule.escalationMinutes !== undefined ? String(rule.escalationMinutes) : "",
        };
      }
      setOverrides(draft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    let current = true;
    function failed(cause: unknown) {
      if (current) setError(cause instanceof Error ? cause.message : String(cause));
    }
    if (panel === "attention") void listAttentionKinds().then(result => { if (current) setKinds(result.kinds); }, failed);
    if (panel === "alerts") void listP0CapAlerts({ limit: 50 }).then(result => { if (current) setAlerts(result); }, failed);
    if (panel === "metrics") void getAttentionMetrics({}).then(result => { if (current) setMetrics(result); }, failed);
    return () => { current = false; };
  }, [panel, revision]);

  async function saveNumberSetting(key: string, raw: string, min: number, max: number) {
    const val = Number(raw);
    if (!Number.isInteger(val) || val < min || val > max) {
      setError(t("notifications.admin.invalidRange", { min, max }));
      return;
    }
    setBusy(key);
    setError("");
    setStatus("");
    try {
      const version = settings?.get(key)?.own?.version ?? 0;
      await callCapability("admin.setting.change", { key, value: val, expectedVersion: version });
      setStatus(t("notifications.admin.policySaved"));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  }

  /** The organization's switch for cards, kept as soon as it is flipped. */
  async function saveCards(on: boolean) {
    setBusy(ATTENTION_CARDS_SETTING);
    setError("");
    setStatus("");
    try {
      await callCapability("admin.setting.change", { key: ATTENTION_CARDS_SETTING, value: on, expectedVersion: settings?.get(ATTENTION_CARDS_SETTING)?.own?.version ?? 0 });
      setStatus(t("notifications.admin.policySaved"));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  }

  async function saveKindOverrides() {
    setBusy(KIND_OVERRIDES_SETTING);
    setError("");
    setStatus("");
    try {
      const entries: AttentionKindOverride[] = [];
      for (const [kind, draft] of Object.entries(overrides)) {
        const level = (attentionLevels as readonly string[]).includes(draft.level) ? draft.level as AttentionLevel : undefined;
        const escNum = draft.escalationMinutes.trim() ? Number(draft.escalationMinutes.trim()) : NaN;
        const escalationMinutes = Number.isInteger(escNum) && escNum >= 1 && escNum <= 240 ? escNum : undefined;
        if (!level && escalationMinutes === undefined) continue;
        entries.push({ kind, ...(level ? { level } : {}), ...(escalationMinutes !== undefined ? { escalationMinutes } : {}) });
      }
      const version = settings?.get(KIND_OVERRIDES_SETTING)?.own?.version ?? 0;
      await callCapability("admin.setting.change", {
        key: KIND_OVERRIDES_SETTING,
        value: formatAttentionKindOverrides(entries),
        expectedVersion: version,
      });
      setStatus(t("notifications.admin.overridesSaved"));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  }

  async function onAck(id: string) {
    setBusy(`ack:${id}`);
    setError("");
    setStatus("");
    try {
      await ackP0CapAlert(id);
      setStatus(t("notifications.admin.alertAcked"));
      setRevision(value => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  }

  async function onSweep() {
    setBusy("sweep");
    setError("");
    setStatus("");
    try {
      const res = await sweepAttention();
      setStatus(t("notifications.admin.sweepDone", {
        repushed: res.repushed,
        escalated: res.escalatedToDelegate,
        woken: res.wokenFromSnooze,
        expired: res.expired,
      }));
      setRevision(value => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  }

  const formatTime = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });

  if (!settings) return <div className="ad-stack" data-testid="admin-notifications-page">
    {error ? <>
      <p className="ad-error" role="alert">{error}</p>
      <button type="button" className="ad-button" onClick={() => void load()}>{t("notifications.admin.retry")}</button>
    </> : <LoadingBar label={t("notifications.loading")}/>}
  </div>;

  return <div className="ad-stack" data-testid="admin-notifications-page">
    {panel === "push" && diagnosticsLink && <p className="ad-actions"><a className="ad-button" href={diagnosticsLink}>{t("notifications.admin.diagnostics")}</a></p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
    {status && <p className="ad-message" role="status">{status}</p>}

    {/* Mentions told after a delay, and whether anything shows as a card (MN1, decision 0094). */}
    {panel === "general" && <section className="ad-section" aria-labelledby="nt-admin-mentions">
      <h2 id="nt-admin-mentions">{t("notifications.admin.mentionsHeading")}</h2>
      <p className="ad-note">{t("notifications.admin.mentionsLead")}</p>
      <div className="nt-admin-policy-grid">
        <label className="nt-admin-policy-card">
          <span>{t("notifications.admin.mentionDelaySeconds", { most: MOST_MENTION_DELAY_SECONDS })}</span>
          <div className="nt-admin-policy-row">
            <input type="number" className="ad-input" min={0} max={MOST_MENTION_DELAY_SECONDS} value={mentionDelay} onChange={(e) => setMentionDelay(e.target.value)} data-testid="admin-mention-delay"/>
            <button type="button" className="ad-button primary" disabled={busy !== ""} onClick={() => void saveNumberSetting(MENTION_DELAY_SETTING, mentionDelay, 0, MOST_MENTION_DELAY_SECONDS)}>
              {t("notifications.admin.save")}
            </button>
          </div>
          <small className="ad-note">{t("notifications.admin.mentionDelayNote")}</small>
        </label>
        <label className="nt-admin-policy-card">
          <span>{t("notifications.admin.cardsEnabled")}</span>
          <div className="nt-admin-policy-row">
            <input type="checkbox" checked={cardsOn} disabled={!loaded || busy !== ""} onChange={(e) => { setCardsOn(e.target.checked); void saveCards(e.target.checked); }} data-testid="admin-attention-cards"/>
          </div>
          <small className="ad-note">{t("notifications.admin.cardsNote")}</small>
        </label>
      </div>
    </section>}

    {/* 1. Attention Policy */}
    {panel === "attention" && <section className="ad-section" aria-labelledby="nt-admin-policy">
      <h2 id="nt-admin-policy">{t("notifications.admin.policyHeading")}</h2>
      <p className="ad-note">{t("notifications.admin.policyLead")}</p>
      <div className="nt-admin-policy-grid">
        <label className="nt-admin-policy-card">
          <span>{t("notifications.admin.p0DailyCap")}</span>
          <div className="nt-admin-policy-row">
            <input type="number" className="ad-input" min={1} max={50} value={p0Cap} onChange={(e) => setP0Cap(e.target.value)} data-testid="admin-attention-p0cap"/>
            <button type="button" className="ad-button primary" disabled={busy !== ""} onClick={() => void saveNumberSetting(P0_DAILY_CAP_SETTING, p0Cap, 1, 50)}>
              {t("notifications.admin.save")}
            </button>
          </div>
        </label>
        <label className="nt-admin-policy-card">
          <span>{t("notifications.admin.p0EscalationMinutes")}</span>
          <div className="nt-admin-policy-row">
            <input type="number" className="ad-input" min={1} max={240} value={p0EscMin} onChange={(e) => setP0EscMin(e.target.value)} data-testid="admin-attention-escalation"/>
            <button type="button" className="ad-button primary" disabled={busy !== ""} onClick={() => void saveNumberSetting(P0_ESCALATION_MINUTES_SETTING, p0EscMin, 1, 240)}>
              {t("notifications.admin.save")}
            </button>
          </div>
        </label>
        <label className="nt-admin-policy-card">
          <span>{t("notifications.admin.cardCollapseSeconds")}</span>
          <div className="nt-admin-policy-row">
            <input type="number" className="ad-input" min={5} max={300} value={collapseSec} onChange={(e) => setCollapseSec(e.target.value)} data-testid="admin-attention-collapse"/>
            <button type="button" className="ad-button primary" disabled={busy !== ""} onClick={() => void saveNumberSetting(CARD_COLLAPSE_SECONDS_SETTING, collapseSec, 5, 300)}>
              {t("notifications.admin.save")}
            </button>
          </div>
        </label>
      </div>

      <h3 className="nt-admin-subhead">{t("notifications.admin.kindOverridesHeading")}</h3>
      <p className="ad-note">{t("notifications.admin.kindOverridesLead")}</p>
      <input className="ad-input" type="search" aria-label={t("notifications.admin.findKind")} placeholder={t("notifications.admin.findKind")} value={filter} onChange={event => setFilter(event.target.value)}/>
      <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("notifications.admin.kindOverridesHeading")}>
        <thead>
          <tr>
            <th>{t("notifications.admin.colKind")}</th>
            <th>{t("notifications.admin.colDefaultLevel")}</th>
            <th>{t("notifications.admin.colOverrideLevel")}</th>
            <th>{t("notifications.admin.colOverrideEscalation")}</th>
            <th>{t("notifications.admin.colP0Criteria")}</th>
          </tr>
        </thead>
        <tbody>
          {kinds.filter(kind => attentionKindName(t, kind.id, kind.description).toLocaleLowerCase(locale).includes(filter.trim().toLocaleLowerCase(locale))).map((kind) => {
            const draft = overrides[kind.id] ?? { level: "", escalationMinutes: "" };
            const name = attentionKindName(t, kind.id, kind.description);
            return <tr key={kind.id}>
              <td className="ad-record-title" title={kind.id}>{name}</td>
              <td data-label={t("notifications.admin.colDefaultLevel")}>{kind.defaultLevel}</td>
              <td data-label={t("notifications.admin.colOverrideLevel")}>
                <SelectControl
                  className="ad-input nt-admin-override-select"
                  aria-label={t("notifications.admin.overrideLevelFor", { kind: name })}
                  value={draft.level}
                  onChange={(e) => setOverrides((prev) => ({ ...prev, [kind.id]: { ...draft, level: e.target.value } }))}
                >
                  <option value="">{t("notifications.admin.useDefault")}</option>
                  {attentionLevels.map((lvl) => <option key={lvl} value={lvl}>{lvl}</option>)}
                </SelectControl>
              </td>
              <td data-label={t("notifications.admin.colOverrideEscalation")}>
                <input
                  type="number"
                  className="ad-input nt-admin-override-num"
                  min={1}
                  max={240}
                  placeholder={p0EscMin}
                  aria-label={t("notifications.admin.overrideEscalationFor", { kind: name })}
                  value={draft.escalationMinutes}
                  onChange={(e) => setOverrides((prev) => ({ ...prev, [kind.id]: { ...draft, escalationMinutes: e.target.value } }))}
                />
              </td>
              <td data-label={t("notifications.admin.colP0Criteria")}>{kind.p0Criteria}</td>
            </tr>;
          })}
        </tbody>
      </table></div>
      <div className="ad-actions">
        <button type="button" className="ad-button primary" disabled={busy !== ""} onClick={() => void saveKindOverrides()} data-testid="admin-attention-save-overrides">
          {t("notifications.admin.saveOverrides")}
        </button>
      </div>
    </section>}

    {/* 2. P0 Cap Breach Alerts */}
    {panel === "alerts" && <section className="ad-section" aria-labelledby="nt-admin-capalerts" data-testid="admin-attention-capalerts">
      <div className="ad-actions">
        <h2 id="nt-admin-capalerts">{t("notifications.admin.capAlertsHeading")}</h2>
        <button type="button" className="ad-button" disabled={busy !== ""} onClick={() => void onSweep()}>
          {t("notifications.admin.runSweep")}
        </button>
      </div>
      <p className="ad-note">{t("notifications.admin.capAlertsLead")}</p>
      {alerts.length === 0 ? <p className="ad-note">{t("notifications.admin.capAlertsEmpty")}</p> : (
        <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("notifications.admin.capAlertsHeading")}>
          <thead>
            <tr>
              <th>{t("notifications.admin.colDay")}</th>
              <th>{t("notifications.admin.colP0Count")}</th>
              <th>{t("notifications.admin.colTopKinds")}</th>
              <th>{t("notifications.admin.colStatus")}</th>
              <th>{t("notifications.admin.colAction")}</th>
            </tr>
          </thead>
          <tbody>
            {alerts.map((alert) => <tr key={alert.id}>
              <td className="ad-record-title">{alert.day}</td>
              <td data-label={t("notifications.admin.colP0Count")}>{alert.p0Count} / {alert.cap}</td>
              <td data-label={t("notifications.admin.colTopKinds")}>{alert.topKinds.join(", ") || "—"}</td>
              <td data-label={t("notifications.admin.colStatus")}>{alert.acknowledgedAt ? t("notifications.admin.ackedAt", { when: formatTime(alert.acknowledgedAt) }) : t("notifications.admin.unacknowledged")}</td>
              <td>
                {!alert.acknowledgedAt && <button type="button" className="ad-button" disabled={busy !== ""} onClick={() => void onAck(alert.id)}>
                  {t("notifications.admin.acknowledge")}
                </button>}
              </td>
            </tr>)}
          </tbody>
        </table></div>
      )}
    </section>}

    {/* 3. K.9 Aggregate Attention Metrics (S.1 minimum group size strictly enforced; never exposes exact headcount on suppressed rows) */}
    {panel === "metrics" && <section className="ad-section" aria-labelledby="nt-admin-metrics" data-testid="admin-attention-metrics">
      <h2 id="nt-admin-metrics">{t("notifications.admin.metricsHeading")}</h2>
      <p className="ad-note">{t("notifications.admin.metricsLead", { min: metrics?.minimumGroupSize ?? 10 })}</p>
      {!metrics || metrics.groups.length === 0 ? <p className="ad-note">{t("notifications.admin.metricsEmpty")}</p> : (
        <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("notifications.admin.metricsHeading")}>
          <thead>
            <tr>
              <th>{t("notifications.admin.colDepartment")}</th>
              <th>{t("notifications.admin.colKind")}</th>
              <th>{t("notifications.admin.colPeople")}</th>
              <th>{t("notifications.admin.colItems")}</th>
              <th>{t("notifications.admin.colAvgDecision")}</th>
              <th>{t("notifications.admin.colCardShare")}</th>
              <th>{t("notifications.admin.colOpenedShare")}</th>
              <th>{t("notifications.admin.colIgnoredShare")}</th>
              <th>{t("notifications.admin.colP0Rate")}</th>
              <th>{t("notifications.admin.colEscalationRate")}</th>
            </tr>
          </thead>
          <tbody>
            {metrics.groups.map((row, idx) => <tr key={`${row.departmentId ?? "org"}-${row.kind ?? "all"}-${idx}`}>
              <td className="ad-record-title">{row.departmentName ?? t("notifications.admin.orgUnassigned")}</td>
              <td data-label={t("notifications.admin.colKind")}><code>{row.kind ?? "—"}</code></td>
              <td data-label={t("notifications.admin.colPeople")}>{row.suppressed ? (row.suppressedReason ?? t("notifications.admin.suppressedCohort", { count: metrics.minimumGroupSize })) : row.headcount}</td>
              <td data-label={t("notifications.admin.colItems")}>{row.suppressed || !row.metrics ? "—" : row.metrics.count}</td>
              <td data-label={t("notifications.admin.colAvgDecision")}>{row.suppressed || !row.metrics ? "—" : formatDuration(row.metrics.avgTimeToDecisionMs)}</td>
              <td data-label={t("notifications.admin.colCardShare")}>{row.suppressed || !row.metrics ? "—" : pct(row.metrics.decidedFromCardShare)}</td>
              <td data-label={t("notifications.admin.colOpenedShare")}>{row.suppressed || !row.metrics ? "—" : pct(row.metrics.openedBeforeDecideShare)}</td>
              <td data-label={t("notifications.admin.colIgnoredShare")}>{row.suppressed || !row.metrics ? "—" : pct(row.metrics.ignoredSnoozedExpiredShare)}</td>
              <td data-label={t("notifications.admin.colP0Rate")}>{row.suppressed || !row.metrics ? "—" : row.metrics.p0PerPersonPerDay.toFixed(2)}</td>
              <td data-label={t("notifications.admin.colEscalationRate")}>{row.suppressed || !row.metrics ? "—" : pct(row.metrics.escalationRate)}</td>
            </tr>)}
          </tbody>
        </table></div>
      )}
    </section>}
  </div>;
}
