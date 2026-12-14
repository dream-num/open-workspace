import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { ClipboardList, Globe, Mic, Settings, Video, X } from "@open-workspace/client-core/ui/icons";
import { FLOATING_CHOICES, floatingChoice } from "./call/floating-choice";

/*
 * Settings, from More options before or during the call, as Google Meet keeps them (docs/ui/meet.md, "Settings"): a dialog with its
 * tabs down the start side. Only the lobby checks the network. In a call General controls automatic
 * picture-in-picture (RTC-066) and the host manages meeting records in Host controls.
 */
type SettingsPage = "general" | "audio" | "video" | "network" | "after";

export function MeetSettings({ onClose, video, audio, lobby }: {
  onClose(): void; video: ReactNode; audio: ReactNode;
  lobby?: { network: ReactNode; after?: ReactNode };
}) {
  const t = useT();
  const title = useId();
  const [page, setPage] = useState<SettingsPage>(lobby ? "audio" : "general");
  const sections = [
    { key: "audio", label: t("meet.settings.audio"), icon: Mic, content: audio },
    { key: "video", label: t("meet.settings.video"), icon: Video, content: video },
    { key: "network", label: t("meet.network.checkButton"), icon: Globe, content: lobby?.network },
    { key: "after", label: t("meet.afterMeeting.title"), icon: ClipboardList, content: lobby?.after },
    { key: "general", label: t("meet.settings.general"), icon: Settings, content: !lobby && <GeneralSettings/> },
  ] as const;
  const tabs = sections.filter(tab => tab.content);
  const current = tabs.find(tab => tab.key === page) ?? tabs[0];
  return <Modal className={lobby ? "mc-settings-dialog mg-settings" : "mc-settings-dialog"} labelledBy={title} onClose={onClose}>
    <header className="mc-settings-head">
      <h2 id={title}>{t("meet.settings.title")}</h2>
      <button type="button" className="mc-settings-close" aria-label={t("meet.close")} title={t("meet.close")} onClick={onClose}><X size={24}/></button>
    </header>
    <div className="mc-settings-body">
      <nav className="mc-settings-tabs" aria-label={t("meet.settings.title")}>
        {tabs.map(({ key, label, icon: Icon }) => <button type="button" key={key} onClick={() => setPage(key)}
          aria-current={current.key === key ? "page" : undefined}>
          <Icon size={22}/>{label}
        </button>)}
      </nav>
      <section className="mc-settings-page" aria-label={current.label}>
        {current.content}
      </section>
    </div>
  </Modal>;
}

function GeneralSettings() {
  const t = useT();
  const automatic = useSyncExternalStore(floatingChoice.subscribe, floatingChoice.get, floatingChoice.get);
  return <fieldset className="mc-settings-group">
    <legend>{t("meet.float.automatic")}</legend>
    <p>{t("meet.settings.floatingHint")}</p>
    {FLOATING_CHOICES.map((choice) => <label key={choice} className="mc-settings-choice">
      <input type="radio" name="meet-floating" value={choice} checked={automatic === choice} onChange={() => floatingChoice.set(choice)}/>
      <span>{t(`meet.float.choice.${choice}`)}</span>
    </label>)}
  </fieldset>;
}
