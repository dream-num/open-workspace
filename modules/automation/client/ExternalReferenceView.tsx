import { useEffect, useId, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft, CircleAlert, CircleCheck, ExternalLink, Globe } from "@open-workspace/client-core/ui/icons";
import type { AnchorResolutionResult } from "@open-workspace/core/anchors";
import { externalRecordLocator } from "@open-workspace/core/resource";
import {
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  type StoredExternalRecordReference,
} from "@open-workspace/core/trace-propagation";
import {
  parseOutsideRecordAnchorRoute,
  resolveOutsideRecordPassageTarget,
  type OutsideRecordAnchorTarget,
} from "./knowledge-navigation";

interface ResolvedExternalRefResponse {
  resolution: AnchorResolutionResult;
  reference?: StoredExternalRecordReference & { statusAsOfText: string; anchorHref: string };
  statusAsOfText?: string;
  anchorHref?: string;
}

/*
 * GM3 External Record Reference View (BP78 Part Y.4; XSY-BP-004; Z.17 E.9 `outsideRecord` anchor target).
 * Target of `#/flows/external-ref?connection=<id>&record=<id>&field=<f>&anchor=1`.
 * Re-checks live connection access via `automation.externalRef.resolveAnchor`, highlights the pinned
 * record & field, displays "Status as of <time>, from <system>", links to the live https:// URL when
 * configured, and keeps zero copy of remote record payloads (100% model-free).
 */
export function ExternalReferenceView({ route }: { route: string }) {
  const t = useT();
  const fieldId = useId();
  const [target, setTarget] = useState<OutsideRecordAnchorTarget | undefined>(() => parseOutsideRecordAnchorRoute(route));
  const [resolved, setResolved] = useState<ResolvedExternalRefResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [newStatus, setNewStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");

  useEffect(() => {
    let active = true;
    const parsed = parseOutsideRecordAnchorRoute(route);
    setTarget(parsed);
    setResolved(undefined);
    setError("");
    setSavedNotice("");
    if (!parsed) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void resolveOutsideRecordPassageTarget(parsed)
      .then(async (effective) => {
        if (!active) return;
        setTarget(effective);
        const result = await callCapability<ResolvedExternalRefResponse>(
          AUTOMATION_EXTERNAL_REF_CAPABILITIES.resolveAnchor,
          {
            connectionId: effective.connectionId,
            recordId: effective.recordId,
            ...(effective.field ? { field: effective.field } : {}),
            ...(effective.revision ? { revision: effective.revision } : {}),
          },
        );
        if (!active) return;
        setResolved(result);
        setNewStatus(result.reference?.lastSeenStatus ?? "");
      })
      .catch((err) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [route]);

  const refreshStatus = async (event: FormEvent) => {
    event.preventDefault();
    if (!resolved?.reference || !newStatus.trim() || saving) return;
    setSaving(true);
    setError("");
    setSavedNotice("");
    try {
      const updated = await callCapability<StoredExternalRecordReference & { statusAsOfText: string; anchorHref: string }>(
        AUTOMATION_EXTERNAL_REF_CAPABILITIES.refreshStatus,
        {
          id: resolved.reference.id,
          lastSeenStatus: newStatus.trim(),
        },
      );
      setResolved((prev) => prev ? { ...prev, reference: updated, statusAsOfText: updated.statusAsOfText } : prev);
      setSavedNotice(t("flows.extref.statusUpdated"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  if (!target) {
    return (
      <section className="fl-extref-page" data-testid="outside-record-invalid">
        <a className="fl-back" href="#/flows/traces" aria-label={t("flows.trace.backToTraces")}>
          <ArrowLeft size={20} />
        </a>
        <p className="fl-error" role="alert">{t("flows.extref.invalidRoute")}</p>
      </section>
    );
  }

  const ref = resolved?.reference;
  const unavailable = resolved?.resolution.status === "unavailable";
  const focusedField = target.field ?? ref?.field;
  const safeHref = externalRecordLocator(ref?.href, true);

  return (
    <section
      className="fl-extref-page"
      data-testid="outside-record-detail"
      data-anchor-focused={target.anchor && !unavailable && Boolean(ref) ? "true" : "false"}
    >
      <div className="fl-run-head">
        <a className="fl-back" href="#/flows/traces" aria-label={t("flows.trace.backToTraces")}>
          <ArrowLeft size={20} />
        </a>
        <h1>{ref?.displayLabel ?? t("flows.extref.title")}</h1>
        <span className="fl-badge">
          <Globe size={14} />
          {t("flows.extref.liveReferenceBadge")}
        </span>
      </div>

      {target.anchor && !unavailable && ref && (
        <div
          className="fl-extref-anchor-banner"
          role="status"
          data-testid="outside-record-anchor-banner"
          data-anchor-focused="true"
        >
          <CircleCheck size={18} />
          <div>
            <strong>{t("flows.extref.anchorBannerTitle")}</strong>
            <p>
              {focusedField
                ? t("flows.extref.anchorBannerField", { record: ref.recordId, field: focusedField, system: ref.systemName })
                : t("flows.extref.anchorBannerRecord", { record: ref.recordId, system: ref.systemName })}
            </p>
          </div>
        </div>
      )}

      {loading && <LoadingBar label={t("flows.extref.loading")}/>}
      {error && <p className="fl-error" role="alert">{error}</p>}

      {!loading && unavailable && (
        <div className="fl-extref-unavailable" role="alert" data-testid="outside-record-unavailable">
          <CircleAlert size={20} />
          <div>
            <h2>{t("flows.extref.unavailableTitle")}</h2>
            <p>{t(`flows.extref.reason.${resolved?.resolution.reason ?? "unreadable"}`)}</p>
          </div>
        </div>
      )}

      {!loading && !unavailable && ref && (
        <div className="fl-extref-card">
          <div className="fl-extref-status-box" data-testid="outside-record-status-as-of">
            <span className="fl-field-hint">{t("flows.extref.statusHeading")}</span>
            <strong>{resolved?.statusAsOfText ?? ref.statusAsOfText}</strong>
          </div>

          <p className="fl-field-hint" data-testid="outside-record-no-copy-note">
            {t("flows.extref.noCopyNotice")}
          </p>

          <dl className="fl-extref-meta">
            <div>
              <dt>{t("flows.extref.system")}</dt>
              <dd>{ref.systemName}</dd>
            </div>
            <div>
              <dt>{t("flows.extref.connection")}</dt>
              <dd><code className="fl-wh-mono">{ref.connectionId}</code></dd>
            </div>
            <div>
              <dt>{t("flows.extref.recordType")}</dt>
              <dd>{ref.recordType}</dd>
            </div>
            <div>
              <dt>{t("flows.extref.recordId")}</dt>
              <dd><code className="fl-wh-mono">{ref.recordId}</code></dd>
            </div>
            {focusedField && (
              <div className="fl-extref-field-highlight" data-testid="outside-record-highlighted-field" data-anchor-field={focusedField}>
                <dt>{t("flows.extref.field")}</dt>
                <dd><code className="fl-wh-mono">{focusedField}</code></dd>
              </div>
            )}
          </dl>

          <div className="fl-extref-actions">
            {safeHref && (
              <a
                className="fl-button primary"
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="outside-record-external-link"
              >
                <ExternalLink size={16} />
                {t("flows.extref.openInSystem", { system: ref.systemName })}
              </a>
            )}
            {ref.correlationId && (
              <a
                className="fl-button"
                href={`#/flows/traces?correlation=${encodeURIComponent(ref.correlationId)}`}
              >
                {t("flows.extref.viewTrace")}
              </a>
            )}
          </div>

          <form className="fl-extref-refresh" onSubmit={(e) => void refreshStatus(e)}>
            <label htmlFor={`${fieldId}-status`}>{t("flows.extref.refreshLabel")}</label>
            <div className="fl-wh-copy-row">
              <input
                id={`${fieldId}-status`}
                value={newStatus}
                placeholder={t("flows.extref.refreshPlaceholder")}
                onChange={(e) => setNewStatus(e.target.value)}
              />
              <button type="submit" className="fl-button primary" disabled={saving || !newStatus.trim()}>
                {saving ? t("flows.extref.refreshing") : t("flows.extref.refreshSubmit")}
              </button>
            </div>
            {savedNotice && <p className="fl-field-hint" role="status">{savedNotice}</p>}
          </form>
        </div>
      )}
    </section>
  );
}
