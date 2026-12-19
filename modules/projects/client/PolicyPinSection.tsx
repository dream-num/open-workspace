import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Lock, Plus, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DECISION_SCOPES, type DecisionScope } from "@open-workspace/core/project-records";
import { policiesApi, type DecisionPolicyPinView, type PolicyView } from "./policy-api";

/*
 * BP84-Lite — Decision Detail Policy Pinning & One-Off Exception Section
 * (DEC-BP-083, DEC-BP-AT-29).
 *
 * Displays pinned in-force policy version chips (e.g. "Sales Discount Policy v1 · Effective Jan 1")
 * plus a clear "One-off exception" warning chip when an above-limit exception is recorded,
 * and lets editors pin an in-force policy or record a one-off exception in one click.
 */

export interface PolicyPinSectionProps {
  decisionId: string;
  canEdit: boolean;
  locale: string;
  onChanged?: () => void;
}

function formatEffectiveDate(iso: string | undefined, locale: string): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(parsed);
}

export function PolicyPinSection({ decisionId, canEdit, locale, onChanged }: PolicyPinSectionProps) {
  const t = useT();
  const [pins, setPins] = useState<DecisionPolicyPinView[]>([]);
  const [availablePolicies, setAvailablePolicies] = useState<PolicyView[]>([]);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [selectedPolicyId, setSelectedPolicyId] = useState("");
  const [isException, setIsException] = useState(false);
  const [exceptionReason, setExceptionReason] = useState("");
  const [exceptionScope, setExceptionScope] = useState<DecisionScope>("this_case_only");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [pinsRes, policiesRes] = await Promise.all([
        policiesApi.listPins(decisionId),
        canEdit ? policiesApi.inForce() : Promise.resolve({ asOf: "", policies: [] }),
      ]);
      setPins(pinsRes.pins);
      setAvailablePolicies(policiesRes.policies);
      setSelectedPolicyId((prev) => prev || policiesRes.policies[0]?.id || "");
      setError("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [decisionId, canEdit]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!selectedPolicyId) return;
    if (isException && !exceptionReason.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (isException) {
        await policiesApi.recordException({
          decisionId,
          policyId: selectedPolicyId,
          reason: exceptionReason.trim(),
          scope: exceptionScope,
        });
        setNotice(t("projects.policyPin.exceptionRecordedNotice"));
      } else {
        await policiesApi.pinToDecision({
          decisionId,
          policyId: selectedPolicyId,
        });
        setNotice(t("projects.policyPin.pinnedNotice"));
      }
      setFormOpen(false);
      setIsException(false);
      setExceptionReason("");
      setExceptionScope("this_case_only");
      await load();
      onChanged?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="dc-section-box" data-testid="decision-policy-pin-section">
      <div className="dc-policy-pin-head">
        <h3>
          <ShieldCheck size={16} aria-hidden /> {t("projects.policyPin.title")}
        </h3>
        {canEdit && (
          <button
            type="button"
            className="dc-secondary dc-policy-pin-toggle"
            data-testid="policy-pin-open-form"
            onClick={() => {
              setFormOpen((v) => !v);
              setError("");
              setNotice("");
            }}
          >
            <Plus size={14} aria-hidden /> {t("projects.policyPin.action")}
          </button>
        )}
      </div>

      {notice && <p className="dc-status" role="status">{notice}</p>}
      {error && <p className="dc-error" role="alert">{error}</p>}

      {loading ? (
        <LoadingBar label={t("projects.policyPin.loading")}/>
      ) : pins.length === 0 ? (
        <p className="dc-muted" data-testid="policy-pin-empty">{t("projects.policyPin.empty")}</p>
      ) : (
        <ul className="dc-policy-pin-list" data-testid="policy-pin-list">
          {pins.map((pin) => (
            <li key={pin.id} className="dc-policy-pin-item" data-testid={`policy-pin-item-${pin.policyId}`}>
              <div className="dc-policy-pin-chips">
                <span className="dc-policy-version-chip" data-testid="policy-pin-chip">
                  <Lock size={14} aria-hidden />{" "}
                  {t("projects.policyPin.chip", {
                    title: pin.policyTitle,
                    version: pin.policyVersionNumber,
                    date: formatEffectiveDate(pin.policyEffectiveFrom, locale),
                  })}
                </span>
                {pin.isException && (
                  <span className="dc-policy-exception-chip" data-testid="policy-exception-chip">
                    {pin.exceptionScope === "this_case_only"
                      ? t("projects.policyPin.oneOffExceptionChip")
                      : t("projects.policyPin.exceptionChip")}
                  </span>
                )}
              </div>
              {pin.isException && pin.exceptionReason && (
                <p className="dc-policy-exception-reason" data-testid="policy-exception-reason">
                  {pin.exceptionReason}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}

      {formOpen && canEdit && (
        <form className="dc-policy-pin-form" onSubmit={(e) => void handleSubmit(e)} data-testid="policy-pin-form">
          <label className="dc-field">
            <span>{t("projects.policyPin.selectPolicy")}</span>
            <SelectControl
              data-testid="policy-pin-select"
              value={selectedPolicyId}
              onChange={(e) => setSelectedPolicyId(e.target.value)}
            >
              {availablePolicies.length === 0 ? (
                <option value="">{t("projects.policyPin.noPoliciesAvailable")}</option>
              ) : (
                availablePolicies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {`${p.title} (v${p.versionNumber})`}
                  </option>
                ))
              )}
            </SelectControl>
          </label>

          <label className="dc-policy-checkbox">
            <input
              type="checkbox"
              data-testid="policy-pin-is-exception"
              checked={isException}
              onChange={(e) => setIsException(e.target.checked)}
            />
            <span>{t("projects.policyPin.markAsException")}</span>
          </label>

          {isException && (
            <>
              <label className="dc-field">
                <span>{t("projects.policyPin.exceptionScope")}</span>
                <SelectControl
                  data-testid="policy-pin-exception-scope"
                  value={exceptionScope}
                  onChange={(e) => setExceptionScope(e.target.value as DecisionScope)}
                >
                  {DECISION_SCOPES.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc === "this_case_only"
                        ? t("projects.policyPin.scopeOneOff")
                        : t(`projects.scope.${sc}`)}
                    </option>
                  ))}
                </SelectControl>
              </label>
              <label className="dc-field">
                <span>{t("projects.policyPin.exceptionReason")}</span>
                <textarea
                  data-testid="policy-pin-exception-reason"
                  required
                  value={exceptionReason}
                  placeholder={t("projects.policyPin.exceptionReasonPlaceholder")}
                  onChange={(e) => setExceptionReason(e.target.value)}
                />
              </label>
            </>
          )}

          <div className="dc-policy-form-actions">
            <button
              type="submit"
              className="dc-primary"
              data-testid="policy-pin-submit"
              disabled={busy || !selectedPolicyId || (isException && !exceptionReason.trim())}
            >
              {isException ? t("projects.policyPin.submitException") : t("projects.policyPin.submitPin")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
