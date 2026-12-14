import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Mic, Settings, Video, X } from "@open-workspace/client-core/ui/icons";
import { FLOATING_CHOICES, floatingChoice } from "./call/floating-choice";

/*
 * Settings, from More options in the call, as Google Meet keeps them (docs/ui/meet.md, "Settings"): a dialog with its
 * tabs down the start side. General holds the automatic
 * picture-in-picture choice (RTC-066), where Google Meet puts it.
 */
export function MeetSettings({ onClose, video, audio }: { onClose(): void; video: ReactNode; audio: ReactNode }) {
  const t = useT();
  const title = useId();
  const [page, setPage] = useState<"general" | "audio" | "video">("general");
  const automatic = useSyncExternalStore(floatingChoice.subscribe, floatingChoice.get, floatingChoice.get);
  return <Modal className="mc-settings-dialog" labelledBy={title} onClose={onClose}>
    <header className="mc-settings-head">
      <h2 id={title}>{t("meet.settings.title")}</h2>
      <button type="button" className="mc-settings-close" aria-label={t("meet.close")} title={t("meet.close")} onClick={onClose}><X size={24}/></button>
    </header>
    <div className="mc-settings-body">
      <nav className="mc-settings-tabs" aria-label={t("meet.settings.title")}>
        {(["audio", "video", "general"] as const).map(key => <button type="button" key={key} onClick={() => setPage(key)}
          aria-current={page === key ? "page" : undefined}>
          {key === "audio" ? <Mic size={22}/> : key === "video" ? <Video size={22}/> : <Settings size={22}/>}
          {t(`meet.settings.${key}`)}
        </button>)}
      </nav>
      <section className="mc-settings-page" aria-label={t(`meet.settings.${page}`)}>
        {page === "video" ? video : page === "audio" ? audio : <fieldset className="mc-settings-group">
          <legend>{t("meet.float.automatic")}</legend>
          <p>{t("meet.settings.floatingHint")}</p>
          {FLOATING_CHOICES.map((choice) => <label key={choice} className="mc-settings-choice">
            <input type="radio" name="meet-floating" value={choice} checked={automatic === choice} onChange={() => floatingChoice.set(choice)}/>
            <span>{t(`meet.float.choice.${choice}`)}</span>
          </label>)}
        </fieldset>}
      </section>
    </div>
  </Modal>;
}
