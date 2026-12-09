import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { CircleCheck, Globe, Workflow } from "@open-workspace/client-core/ui/icons";
import type { DeclaredProcessDriver } from "@open-workspace/core/trace-propagation";

/*
 * GM3 Declared Process Driver & Handover Card (BP78 Part Y.5; XSY-BP-005, XSY-BP-AT-05).
 * Clearly distinguishes "Driven by Workspace" from "Driven by <outside system> (handover reported once, no workspace retries)".
 * 100% model-free (Part P.3).
 */
export function DriverHandoverCard({ driver }: { driver: DeclaredProcessDriver }) {
  const t = useT();
  const locale = useLocale();
  const isOutside = driver.driverKind === "outside_system";
  const systemName = driver.driverSystemName ?? t("flows.driver.outsideFallback");

  return (
    <article
      className={`fl-driver-card ${isOutside ? "outside" : "workspace"}`}
      data-testid="driver-handover-card"
      data-driver-kind={driver.driverKind}
      data-handover-state={driver.handoverState}
    >
      <div className="fl-driver-head">
        <span className={`fl-badge ${isOutside ? "fl-driver-badge-outside" : "done"}`} data-testid="driver-ownership-badge">
          {isOutside ? <Globe size={14} /> : <Workflow size={14} />}
          {isOutside
            ? t("flows.driver.drivenByOutside", { system: systemName })
            : t("flows.driver.drivenByWorkspace")}
        </span>
        <span className={`fl-badge ${driver.handoverState === "completed_reported" ? "done" : driver.handoverState === "failed" ? "failed" : ""}`} data-testid="driver-handover-state">
          {driver.handoverState === "completed_reported" && <CircleCheck size={14} />}
          {t(`flows.driver.state.${driver.handoverState}`)}
        </span>
      </div>

      <p className="fl-driver-target">
        <strong>{t(`flows.driver.target.${driver.targetKind}`)}</strong>
        {" · "}
        <code className="fl-wh-mono">{driver.targetId}</code>
      </p>

      <p className="fl-field-hint" data-testid="driver-retry-boundary">
        {isOutside
          ? t("flows.driver.outsideBoundaryHint", { system: systemName })
          : t("flows.driver.workspaceBoundaryHint")}
      </p>

      <div className="fl-driver-handovers">
        {driver.startHandover && (
          <div className="fl-driver-point">
            <span className="fl-field-hint">{t("flows.driver.startPoint")}</span>
            <code>{driver.startHandover.name}</code>
          </div>
        )}
        {driver.endHandover && (
          <div className="fl-driver-point">
            <span className="fl-field-hint">{t("flows.driver.endPoint")}</span>
            <code>{driver.endHandover.name}</code>
          </div>
        )}
      </div>

      {driver.completedAt !== undefined && (
        <p className="fl-field-hint" data-testid="driver-completed-at">
          {t("flows.driver.completedAt", { when: formatWhen(driver.completedAt, locale) })}
        </p>
      )}
    </article>
  );
}
