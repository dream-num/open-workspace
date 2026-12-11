import { useId, useSyncExternalStore } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { FLOATING_CHOICES, floatingChoice } from "./call/floating-choice";

/*
 * Settings, from More options in the call, as Google Meet keeps them (docs/ui/meet.md, "Settings"): a dialog with its
 * tabs down the start side. Only General is drawn: the devices are chosen from the microphone's and the camera's own
 * menus in the bar, and captions from their button, so those tabs would repeat them. General holds the automatic
 * picture-in-picture choice (RTC-066), where Google Meet puts it.
 */
export function MeetSettings({ onClose }: { onClose(): void }) {
  const t = useT();
  const title = useId();
  const automatic = useSyncExternalStore(floatingChoice.subscribe, floatingChoice.get, floatingChoice.get);
  return <Modal className="mc-settings-dialog" labelledBy={title} onClose={onClose}>
    <header className="mc-settings-head">
      <h2 id={title}>{t("meet.settings.title")}</h2>
      <button type="button" className="mc-settings-close" aria-label={t("meet.close")} title={t("meet.close")} onClick={onClose}><X size={24}/></button>
    </header>
    <div className="mc-settings-body">
      <nav className="mc-settings-tabs" aria-label={t("meet.settings.title")}>
        <button type="button" aria-current="page">{t("meet.settings.general")}</button>
      </nav>
      <section className="mc-settings-page" aria-label={t("meet.settings.general")}>
        <fieldset className="mc-settings-group">
          <legend>{t("meet.float.automatic")}</legend>
          <p>{t("meet.settings.floatingHint")}</p>
          {FLOATING_CHOICES.map((choice) => <label key={choice} className="mc-settings-choice">
            <input type="radio" name="meet-floating" value={choice} checked={automatic === choice} onChange={() => floatingChoice.set(choice)}/>
            <span>{t(`meet.float.choice.${choice}`)}</span>
          </label>)}
        </fieldset>
      </section>
    </div>
  </Modal>;
}
