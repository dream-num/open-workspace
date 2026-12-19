import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayMoney, displayTimeZone } from "@open-workspace/client-core/localization";
import { activityCalendar } from "@open-workspace/client-core/model";
import { addDays, createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { useEffect, useId, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type {
  ApprovalAgentDelegationView,
  ApprovalDelegateView,
  ApprovalTemplateView,
} from "@open-workspace/core/approvals";
import { savedStarterText } from "@open-workspace/core/approval-starters";
import { DateField } from "./DateField";
import { approvalsApi } from "./api";

interface DelegationModalProps {
  templates: ApprovalTemplateView[];
  onClose: () => void;
}

export function DelegationModal({ templates, onClose }: DelegationModalProps) {
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const [tab, setTab] = useState<"away" | "agent">("away");
  const [away, setAway] = useState<ApprovalDelegateView | null>(null);
  const [delegatePick, setDelegatePick] = useState<{ id: string; name: string } | null>(null);
  const [startDate, setStartDate] = useState(() => activityCalendar().today);
  const [endDate, setEndDate] = useState(() => addDays(activityCalendar().today, 7));
  const [reason, setReason] = useState("");

  const [agentDelegations, setAgentDelegations] = useState<ApprovalAgentDelegationView[]>([]);
  const published = templates.filter((item) => item.status === "published");
  const [agentTemplateId, setAgentTemplateId] = useState(published[0]?.id ?? "");
  const [allowApprove, setAllowApprove] = useState(true);
  const [allowDecline, setAllowDecline] = useState(false);
  const [maxAmount, setMaxAmount] = useState("1000");
  const [currency, setCurrency] = useState("USD");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function load() {
    try {
      const [awayRes, agentRes] = await Promise.all([
        approvalsApi.getAwayDelegate(),
        approvalsApi.listAgentDelegations(),
      ]);
      setAway(awayRes.delegate);
      if (awayRes.delegate) {
        setDelegatePick({
          id: awayRes.delegate.delegateUserId,
          name: awayRes.delegate.delegateUserName ?? awayRes.delegate.delegateUserId,
        });
        setStartDate(activityCalendar().day(awayRes.delegate.startsAt));
        setEndDate(activityCalendar().day(awayRes.delegate.endsAt));
        setReason(awayRes.delegate.reason ?? "");
      }
      setAgentDelegations(agentRes.delegations);
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function saveAway() {
    if (!delegatePick) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const time = createTimeService();
      const zone = displayTimeZone();
      const startsAt = epochMilliseconds(time.dayBounds(startDate, zone).start);
      // The delegate's end is inclusive.
      const endsAt = epochMilliseconds(time.dayBounds(endDate, zone).end) - 1;
      const res = await approvalsApi.setAwayDelegate({
        delegateUserId: delegatePick.id,
        startsAt,
        endsAt,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        active: true,
      });
      setAway(res.delegate);
      setNotice(t("approvals.delegation.saved"));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function clearAway() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approvalsApi.setAwayDelegate({ active: false });
      setAway(null);
      setDelegatePick(null);
      setNotice(t("approvals.delegation.cleared"));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function grantAgent() {
    if (!agentTemplateId) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approvalsApi.setAgentDelegation({
        templateId: agentTemplateId,
        allowApprove,
        allowDecline,
        maxAmount: maxAmount.trim() === "" ? null : Number(maxAmount),
        currency: currency.trim() || "USD",
        active: true,
      });
      await load();
      setNotice(t("approvals.delegation.agentSaved"));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function revokeAgent(templateId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approvalsApi.setAgentDelegation({ templateId, active: false });
      await load();
      setNotice(t("approvals.delegation.agentRevoked"));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} className="ap-modal" labelledBy={titleId}>
      <div className="ap-panel-head" style={{ marginBottom: 12 }}>
        <h2 id={titleId}>{t("approvals.delegation.title")}</h2>
        <button type="button" className="ap-icon-btn" aria-label={t("approvals.action.close")} onClick={onClose}>
          <X size={18} />
        </button>
      </div>

      <div className="ap-tabs">
        <button
          type="button"
          className={tab === "away" ? "ap-primary" : "ap-secondary"}
          onClick={() => setTab("away")}
        >
          {t("approvals.delegation.awayTab")}
        </button>
        <button
          type="button"
          className={tab === "agent" ? "ap-primary" : "ap-secondary"}
          onClick={() => setTab("agent")}
        >
          {t("approvals.delegation.agentTab")}
        </button>
      </div>

      {tab === "away" ? (
        <div className="ap-form">
          <p className="ap-muted">{t("approvals.delegation.awayHelp")}</p>
          <div className="ap-field">
            <span>{t("approvals.delegation.delegatePerson")}</span>
            <PeoplePicker
              label={t("approvals.delegation.delegatePerson")}
              placeholder={t("approvals.delegation.delegatePlaceholder")}
              kinds={["person"]}
              onPick={(entry) => setDelegatePick({ id: entry.id, name: entry.name })}
            />
            {delegatePick && <span className="ap-pill ap-pill-delegate"><PersonChip id={delegatePick.id} name={delegatePick.name} size={22}/></span>}
          </div>
          <div className="ap-row">
            <label className="ap-field" style={{ flex: 1 }}>
              <span>{t("approvals.delegation.startDate")}</span>
              <DateField value={startDate} onChange={(e) => setStartDate(e.target.value)} disabled={busy} />
            </label>
            <label className="ap-field" style={{ flex: 1 }}>
              <span>{t("approvals.delegation.endDate")}</span>
              <DateField value={endDate} onChange={(e) => setEndDate(e.target.value)} disabled={busy} />
            </label>
          </div>
          <label className="ap-field">
            <span>{t("approvals.delegation.reason")}</span>
            <input
              type="text"
              value={reason}
              placeholder={t("approvals.delegation.reasonPlaceholder")}
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
            />
          </label>
          <div className="ap-row">
            <button type="button" className="ap-primary" disabled={busy || !delegatePick} onClick={saveAway}>
              {t("approvals.action.save")}
            </button>
            {away && (
              <button type="button" className="ap-secondary" disabled={busy} onClick={clearAway}>
                {t("approvals.delegation.clear")}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="ap-form">
          <p className="ap-muted">{t("approvals.delegation.agentHelp")}</p>
          {published.length > 0 && (
            <div className="ap-designer-section">
              <label className="ap-field">
                <span>{t("approvals.new.template")}</span>
                <SelectControl value={agentTemplateId} onChange={(e) => setAgentTemplateId(e.target.value)} disabled={busy}>
                  {published.map((item) => (
                    <option key={item.id} value={item.id}>
                      {savedStarterText(item.slug, "name", item.name, locale)}
                    </option>
                  ))}
                </SelectControl>
              </label>
              <div className="ap-row">
                <label className="ap-check">
                  <input type="checkbox" checked={allowApprove} onChange={(e) => setAllowApprove(e.target.checked)} />
                  <span>{t("approvals.delegation.allowApprove")}</span>
                </label>
                <label className="ap-check">
                  <input type="checkbox" checked={allowDecline} onChange={(e) => setAllowDecline(e.target.checked)} />
                  <span>{t("approvals.delegation.allowDecline")}</span>
                </label>
              </div>
              <div className="ap-row">
                <label className="ap-field" style={{ flex: 1 }}>
                  <span>{t("approvals.delegation.maxAmount")}</span>
                  <input type="number" value={maxAmount} onChange={(e) => setMaxAmount(e.target.value)} disabled={busy} />
                </label>
                <label className="ap-field" style={{ width: 110 }}>
                  <span>{t("approvals.delegation.currency")}</span>
                  <input type="text" value={currency} onChange={(e) => setCurrency(e.target.value)} disabled={busy} />
                </label>
              </div>
              <button type="button" className="ap-primary" disabled={busy || !agentTemplateId} onClick={grantAgent}>
                {t("approvals.delegation.grant")}
              </button>
            </div>
          )}

          {agentDelegations.length > 0 && (
            <div className="ap-list">
              {agentDelegations.map((del) => (
                <div key={del.id} className="ap-card">
                  <div className="ap-card-top">
                    <strong>{del.templateName ?? del.templateId}</strong>
                    <button
                      type="button"
                      className="ap-secondary"
                      disabled={busy}
                      onClick={() => revokeAgent(del.templateId)}
                    >
                      {t("approvals.delegation.revoke")}
                    </button>
                  </div>
                  <div className="ap-card-meta">
                    {del.maxAmount !== null && (
                      <span>
                        {t("approvals.delegation.limitLabel", {
                          amount: displayMoney(del.maxAmount, del.currency ?? "USD"),
                        })}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="ap-error">
          {error}
        </p>
      )}
      {notice && <p className="ap-notice">{notice}</p>}

      <footer className="ap-modal-footer">
        <button type="button" onClick={onClose}>
          {t("approvals.action.close")}
        </button>
      </footer>
    </Modal>
  );
}
