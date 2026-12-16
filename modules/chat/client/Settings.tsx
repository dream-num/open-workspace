import { Switch } from "@open-workspace/client-core/ui/Switch";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Image, X } from "@open-workspace/client-core/ui/icons";
import type { AutomaticTranslation, TranslationLevel } from "@open-workspace/core/translation";
import { useEffect, useState } from "react";
import { chatApi } from "./api";

/*
 * Chat settings as Google Chat has them (docs/ui/chat.md, "With a second person", the row "Settings"): a dialog with
 * its sections on the left as pills and cards on the right. Privacy controls remain available even when the
 * translator is not configured. A managed setting shows its effective value and explains the lock.
 */

const levels: Record<TranslationLevel, string> = {
  default: "chat.settings.fromDefault", deployment: "chat.settings.fromDeployment", organization: "chat.settings.fromOrganization", person: "chat.settings.fromYou",
};

export function ChatSettings({ automatic, onChanged, splitPane, onSplitPane, onClose }: {
  automatic?: AutomaticTranslation; onChanged(state: AutomaticTranslation): void;
  splitPane: boolean; onSplitPane(enabled: boolean): void; onClose(): void;
}) {
  const t = useT();
  const [permission, setPermission] = useState(() => typeof Notification === "undefined" ? "denied" : Notification.permission);
  const [busy, setBusy] = useState(false);
  const [outsidePreviews, setOutsidePreviews] = useState(true);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [error, setError] = useState("");
  const [preferences, setPreferences] = useState<Awaited<ReturnType<typeof chatApi.preference>>>();
  const [savingReceipt, setSavingReceipt] = useState(false);
  useEffect(() => {
    let active = true;
    void chatApi.preference({}).then(result => {
      if (!active) return;
      setPreferences(result);
      setOutsidePreviews(result.outsideLinkPreviews !== false);
    }).catch(failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, []);
  async function toggleReceipts() {
    if (preferences?.receiptPolicy !== "personal") return;
    setSavingReceipt(true);
    setError("");
    try { setPreferences(await chatApi.preference({ readReceipts: !preferences.readReceipts })); }
    catch (failure) { setError(errorText(failure)); }
    finally { setSavingReceipt(false); }
  }
  async function turn() {
    if (!automatic) return;
    setBusy(true);
    setError("");
    try { onChanged(await chatApi.setAutomatic(!automatic.value, automatic.version)); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function toggleOutsidePreviews() {
    setPreviewBusy(true);
    setError("");
    try {
      const updated = await chatApi.preference({ outsideLinkPreviews: !outsidePreviews });
      if (updated.outsideLinkPreviews !== undefined) setOutsidePreviews(updated.outsideLinkPreviews);
      else setOutsidePreviews(!outsidePreviews);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPreviewBusy(false);
    }
  }
  const locked = automatic?.locked;
  const receiptNote = preferences?.receiptPolicy === "on" ? t("chat.receipts.forcedOn")
    : preferences?.receiptPolicy === "off" ? t("chat.receipts.forcedOff") : t("chat.receipts.hint");
  const note = locked ? t("chat.settings.locked", { level: locked.level, reason: locked.reason }) : automatic ? t(levels[automatic.level]) : "";
  return <Modal className="ch-settings" labelledBy="ch-settings-title" onClose={onClose}>
    <header className="ch-settings-head">
      <h2 id="ch-settings-title">{t("chat.settings.title")}</h2>
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} title={t("chat.close")} onClick={onClose}><X size={24}/></button>
    </header>
    <div className="ch-settings-body">
      <nav className="ch-settings-sections" aria-label={t("chat.settings.sections")}>
        <a href="#ch-settings-media" aria-current="page"><Image size={20}/>{t("chat.settings.messageAndMedia")}</a>
      </nav>
      <section className="ch-settings-card" id="ch-settings-media" aria-labelledby="ch-settings-media-title">
        <h3 id="ch-settings-media-title">{t("chat.settings.messageAndMedia")}</h3>
        <div className="ch-settings-row">
          <div>
            <span>{t("chat.splitPane")}</span>
            <small>{t("chat.splitPane.hint")}</small>
          </div>
          <Switch checked={splitPane} aria-label={t("chat.splitPane")} onCheckedChange={onSplitPane}/>
        </div>
        <div className="ch-settings-row">
          <div>
            <span id="ch-receipts-label">{t("chat.receipts.title")}</span>
            <small id="ch-receipts-note">{receiptNote}</small>
          </div>
          <Switch checked={Boolean(preferences?.readReceipts)} aria-label={t("chat.receipts.title")}
            disabled={savingReceipt || preferences?.receiptPolicy !== "personal"} onCheckedChange={() => void toggleReceipts()}/>
        </div>
        {automatic && <div className="ch-settings-row">
          <div>
            <span id="ch-automatic-label">{t("chat.settings.automaticTranslation")}</span>
            <small id="ch-automatic-note">{t("chat.settings.automaticTranslationHint")} {note}</small>
          </div>
          <button type="button" role="switch" className={`ch-setting-switch ${automatic.value ? "on" : ""}`} aria-checked={automatic.value}
            aria-labelledby="ch-automatic-label" aria-describedby="ch-automatic-note" disabled={busy || Boolean(locked)} onClick={() => void turn()}><span/></button>
        </div>}
        <div className="ch-settings-row">
          <div>
            <span id="ch-outside-preview-label">{t("chat.settings.outsideLinkPreviews")}</span>
            <small id="ch-outside-preview-note">{t("chat.settings.outsideLinkPreviewsHint")}</small>
          </div>
          <button type="button" role="switch" className={`ch-setting-switch ${outsidePreviews ? "on" : ""}`} aria-checked={outsidePreviews}
            aria-labelledby="ch-outside-preview-label" aria-describedby="ch-outside-preview-note" disabled={previewBusy || !preferences} onClick={() => void toggleOutsidePreviews()}><span/></button>
        </div>
        {permission === "default" && <div className="ch-settings-row">
          <button type="button" className="text-button" onClick={() => void Notification.requestPermission().then(setPermission, failure => setError(errorText(failure)))}>
            {t("chat.allowBrowserNotifications")}
          </button>
        </div>}
        {error && <p className="ch-error" role="alert">{error}</p>}
      </section>
    </div>
  </Modal>;
}
