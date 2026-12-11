import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { useCallback, useEffect, useId, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Mail, RefreshCw, X } from "@open-workspace/client-core/ui/icons";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { calendarApi, type MailPreferenceView, type MailSyncResult } from "./api";

export function EventsFromMailDialog({ zone, onClose, onSynced }: {
  zone: TimeZoneId;
  onClose: () => void;
  onSynced: (message: string) => void;
}) {
  const t = useT();
  const heading = useId();
  const [pref, setPref] = useState<MailPreferenceView>();
  const [syncing, setSyncing] = useState(false);
  const [savingPref, setSavingPref] = useState(false);
  const [result, setResult] = useState<MailSyncResult>();
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async () => {
    try {
      setPref(await calendarApi.mailPreference());
      setProblem(undefined);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const toggle = async (next: boolean) => {
    setSavingPref(true);
    setProblem(undefined);
    try {
      await calendarApi.setMailPreference(next);
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSavingPref(false);
    }
  };

  const scanNow = async () => {
    setSyncing(true);
    setProblem(undefined);
    try {
      const res = await calendarApi.syncMail({ timeZone: zone });
      setResult(res);
      await load();
      if (res.created.length > 0) {
        onSynced(t("calendar.mail.syncedToast", { count: res.created.length }));
      }
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSyncing(false);
    }
  };

  const disabledReason = pref && !pref.organizationEnabled
    ? t("calendar.mail.orgDisabled")
    : pref?.locked ? t("calendar.mail.locked") : undefined;

  return <Modal className="cal-bp34-modal" labelledBy={heading} onClose={onClose}>
    <header className="cal-bp34-head">
      <h2 id={heading}><Mail size={20} aria-hidden/> {t("calendar.mail.title")}</h2>
      <button type="button" className="cal-round" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="cal-bp34-body">
      <p className="cal-muted">{t("calendar.mail.description")}</p>
      {pref && (
        <label className="cal-check cal-mail-toggle">
          <Checkbox checked={pref.enabled} disabled={savingPref || Boolean(disabledReason)}
            onChange={(e) => void toggle(e.target.checked)}/>
          <span>{t("calendar.mail.enableToggle")}</span>
        </label>
      )}
      {disabledReason && <p className="cal-muted">{disabledReason}</p>}
      {pref && <p className="cal-muted">{t("calendar.mail.importedTotal", { count: pref.importedCount })}</p>}

      <div className="cal-mail-actions">
        <button type="button" className="cal-filled" disabled={syncing || !pref?.enabled} onClick={() => void scanNow()}>
          <RefreshCw size={16} aria-hidden/> {syncing ? t("calendar.mail.scanning") : t("calendar.mail.scanNow")}
        </button>
      </div>

      {result && (
        <div className="cal-mail-result" role="status">
          <p>{t("calendar.mail.scanSummary", { scanned: result.scannedMessages, created: result.created.length, skipped: result.skippedExisting })}</p>
          {result.created.length > 0 && (
            <ul className="cal-discover-list">
              {result.created.map((item) => (
                <li key={item.eventId} className="cal-discover-item">
                  <strong>{item.title}</strong>
                  <span className="cal-muted">{item.category} · {item.start}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {problem && <p className="cal-problem" role="alert">{problem}</p>}
    </div>
    <div className="cal-dialog-actions">
      <button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.done")}</button>
    </div>
  </Modal>;
}
