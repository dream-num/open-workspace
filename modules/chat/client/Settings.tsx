import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Image, X } from "@open-workspace/client-core/ui/icons";
import type { AutomaticTranslation, TranslationLevel } from "@open-workspace/core/translation";
import { useState } from "react";
import { chatApi } from "./api";

/*
 * Chat settings as Google Chat has them (docs/ui/chat.md, "With a second person", the row "Settings"): a dialog with
 * its sections on the left as pills and cards on the right. Of Google's six sections only "Message & Media" holds
 * something here, automatic translation (CHAT-016); the gear and the dialog are shown only where a translator is
 * offered (CAT-46). The person's switch shows where its value comes from, and is disabled with the reason when a
 * level above locked it (CAT-45).
 */

const levels: Record<TranslationLevel, string> = {
  default: "chat.settings.fromDefault", deployment: "chat.settings.fromDeployment", organization: "chat.settings.fromOrganization", person: "chat.settings.fromYou",
};

export function ChatSettings({ automatic, onChanged, onClose }: { automatic: AutomaticTranslation; onChanged(state: AutomaticTranslation): void; onClose(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [outsidePreviews, setOutsidePreviews] = useState(true);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [error, setError] = useState("");
  async function turn() {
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
  const locked = automatic.locked;
  const note = locked ? t("chat.settings.locked", { level: locked.level, reason: locked.reason }) : t(levels[automatic.level]);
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
            <span id="ch-automatic-label">{t("chat.settings.automaticTranslation")}</span>
            <small id="ch-automatic-note">{t("chat.settings.automaticTranslationHint")} {note}</small>
          </div>
          <button type="button" role="switch" className={`ch-setting-switch ${automatic.value ? "on" : ""}`} aria-checked={automatic.value}
            aria-labelledby="ch-automatic-label" aria-describedby="ch-automatic-note" disabled={busy || Boolean(locked)} onClick={() => void turn()}><span/></button>
        </div>
        <div className="ch-settings-row">
          <div>
            <span id="ch-outside-preview-label">{t("chat.settings.outsideLinkPreviews")}</span>
            <small id="ch-outside-preview-note">{t("chat.settings.outsideLinkPreviewsHint")}</small>
          </div>
          <button type="button" role="switch" className={`ch-setting-switch ${outsidePreviews ? "on" : ""}`} aria-checked={outsidePreviews}
            aria-labelledby="ch-outside-preview-label" aria-describedby="ch-outside-preview-note" disabled={previewBusy} onClick={() => void toggleOutsidePreviews()}><span/></button>
        </div>
        {error && <p className="ch-error" role="alert">{error}</p>}
      </section>
    </div>
  </Modal>;
}
