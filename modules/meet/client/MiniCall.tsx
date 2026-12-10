import { useT } from "@open-workspace/client-core/i18n";
import { Hand, Maximize, Mic, MicOff, PhoneOff, Video, VideoOff } from "@open-workspace/client-core/ui/icons";

/*
 * The call, small, while the person is elsewhere in the workspace (MC1, RTC-063): its name, the microphone, the
 * camera, the hand, Back to meeting and Leave. It knows nothing of where it stands: the room draws it in the shell's
 * dock today, and picture-in-picture (MC2) will draw the same one in its own window. Every action is the room's own.
 */

export interface MiniCallDevice {
  on: boolean;
  /** Why it cannot be turned on or off now; the button is disabled and says so. */
  why?: string;
  busy?: boolean;
}

export interface MiniCallProps {
  title: string;
  microphone: MiniCallDevice;
  camera: MiniCallDevice;
  hand: boolean;
  /** The meeting's page. */
  back: string;
  onToggle(source: "microphone" | "camera"): void;
  onHand(): void;
  onLeave(): void;
}

export function MiniCall({ title, microphone, camera, hand, back, onToggle, onHand, onLeave }: MiniCallProps) {
  const t = useT();
  const device = (source: "microphone" | "camera", state: MiniCallDevice) => {
    const label = t(source === "microphone" ? (state.on ? "meet.control.micOff" : "meet.control.micOn") : (state.on ? "meet.control.cameraOff" : "meet.control.cameraOn"));
    return <button type="button" className={`mc-mini-icon${state.on ? "" : " off"}`} aria-label={label} aria-pressed={!state.on}
      disabled={Boolean(state.why) || state.busy} title={state.why ?? label} onClick={() => onToggle(source)}>
      {source === "microphone" ? (state.on ? <Mic size={20}/> : <MicOff size={20} filled/>) : (state.on ? <Video size={20}/> : <VideoOff size={20} filled/>)}
    </button>;
  };
  const handLabel = t(hand ? "meet.control.lowerHand" : "meet.control.raiseHand");
  return <section className="mc-mini" role="region" aria-label={t("meet.mini.region")} data-testid="mini-call">
    <span className="mc-mini-dot" aria-hidden="true"/>
    <span className="mc-mini-title" title={title}>{title}</span>
    <div className="mc-mini-controls">
      {device("microphone", microphone)}
      {device("camera", camera)}
      <button type="button" className={`mc-mini-icon${hand ? " selected" : ""}`} aria-label={handLabel} aria-pressed={hand} title={handLabel} onClick={onHand}>
        <Hand size={20} filled={hand}/>
      </button>
      <a className="mc-mini-back" href={back} title={t("meet.mini.back")}><Maximize size={18} aria-hidden="true"/><span className="mc-mini-back-label">{t("meet.mini.back")}</span></a>
      <button type="button" className="mc-mini-leave" aria-label={t("meet.control.leave")} title={t("meet.control.leave")} onClick={onLeave}>
        <PhoneOff size={20}/>
      </button>
    </div>
  </section>;
}
