import "./mini-call.css";
import { useT } from "@open-workspace/client-core/i18n";
import { ClosedCaption, Hand, Maximize, Mic, MicOff, PhoneOff, Video, VideoOff } from "@open-workspace/client-core/ui/icons";

/*
 * The call, small, while the person is elsewhere in the workspace (MC1, RTC-063): its name, the microphone, the
 * camera, the hand, Back to meeting and Leave. It knows nothing of where it stands: the room draws it in the shell's
 * dock (MC1) and in the picture-in-picture window (MC2), where captions join it. Every action is the room's own.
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
  /** Captions, where they are offered here: turned on and off as the call's own button does. */
  captions?: MiniCallDevice;
  /** The meeting's page; the floating window has a Back to tab of its own instead. */
  back?: string;
  /** Drawn in the picture-in-picture window rather than in the page's dock. */
  floating?: boolean;
  onToggle(source: "microphone" | "camera"): void;
  onHand(): void;
  onCaptions?(): void;
  onLeave(): void;
}

export function MiniCall({ title, microphone, camera, hand, captions, back, floating, onToggle, onHand, onCaptions, onLeave }: MiniCallProps) {
  const t = useT();
  const device = (source: "microphone" | "camera", state: MiniCallDevice) => {
    const label = t(source === "microphone" ? (state.on ? "meet.control.micOff" : "meet.control.micOn") : (state.on ? "meet.control.cameraOff" : "meet.control.cameraOn"));
    return <button type="button" className={`mc-mini-icon${state.on ? "" : " off"}`} aria-label={label} aria-pressed={!state.on}
      disabled={Boolean(state.why) || state.busy} title={state.why ?? label} onClick={() => onToggle(source)}>
      {source === "microphone" ? (state.on ? <Mic size={20}/> : <MicOff size={20} filled/>) : (state.on ? <Video size={20}/> : <VideoOff size={20} filled/>)}
    </button>;
  };
  const handLabel = t(hand ? "meet.control.lowerHand" : "meet.control.raiseHand");
  const captionsLabel = t(captions?.on ? "meet.captions.turnOff" : "meet.captions.turnOn");
  return <section className={`mc-mini${floating ? " floating" : ""}`} role="region" aria-label={t("meet.mini.region")} data-testid="mini-call">
    {!floating && <span className="mc-mini-dot" aria-hidden="true"/>}
    {!floating && <span className="mc-mini-title" title={title}>{title}</span>}
    <div className="mc-mini-controls">
      {device("microphone", microphone)}
      {device("camera", camera)}
      <button type="button" className={`mc-mini-icon${hand ? " selected" : ""}`} aria-label={handLabel} aria-pressed={hand} title={handLabel} onClick={onHand}>
        <Hand size={20} filled={hand}/>
      </button>
      {captions && <button type="button" className={`mc-mini-icon${captions.on ? " selected" : ""}`} aria-label={captionsLabel} aria-pressed={captions.on}
        disabled={Boolean(captions.why) || captions.busy} title={captions.why || captionsLabel} onClick={onCaptions}>
        <ClosedCaption size={20} filled={captions.on}/>
      </button>}
      {back && <a className="mc-mini-back" href={back} title={t("meet.mini.back")}><Maximize size={18} aria-hidden="true"/><span className="mc-mini-back-label">{t("meet.mini.back")}</span></a>}
      <button type="button" className="mc-mini-leave" aria-label={t("meet.control.leave")} title={t("meet.control.leave")} onClick={onLeave}>
        <PhoneOff size={20}/>
      </button>
    </div>
  </section>;
}
