import { useT } from "@open-workspace/client-core/i18n";
import { keep, release } from "@open-workspace/client-core/kept";
import { Popover } from "@open-workspace/client-core/shell";
import { ChevronDown, Maximize, Pause, Play, ScreenRecord, Scissors, StopCircle, Trash2 } from "@open-workspace/client-core/ui/icons";
import { useState, useSyncExternalStore } from "react";
import { clock, COUNTDOWN_SECONDS, recordingHref, screenRecording, type ScreenRecordingState } from "./capture-recording";

/*
 * The composer's capture button and what a screen recording shows while it is made (CHAT-172, CHAT-168;
 * docs/ui/chat.md, "Capture"). One split button: its main part takes a screenshot at once, since that is what people
 * capture most, and its arrow opens Screenshot and Screen recording. While a recording runs, the main part is how it
 * is stopped. Google Chat has no such button; it stands between Emoji and the recording tools.
 */

export interface CaptureOffer {
  /** Screenshots are offered here. */
  screenshot: boolean;
  /** Screen recordings are offered here; with a reason, shown disabled with it. */
  recording: boolean;
  recordingReason?: string;
}

export function CaptureButton({ offer, running, onScreenshot, onRecording, onStop }: {
  offer: CaptureOffer;
  /** A recording that is running here: its time, shown in the button, which then stops it. */
  running?: { seconds: number };
  onScreenshot(): void; onRecording(): void; onStop(): void;
}) {
  const t = useT();
  if (!offer.screenshot && !offer.recording) return null;
  if (running) {
    const label = t("chat.capture.stopRecording", { time: clock(running.seconds) });
    return <span className="ch-capture recording" data-testid="chat-capture">
      <button type="button" className="ch-capture-main" aria-label={label} title={label} data-testid="chat-capture-stop" onClick={onStop}>
        <span className="ch-capture-dot" aria-hidden="true"/><span className="ch-capture-time">{clock(running.seconds)}</span>
      </button>
    </span>;
  }
  // With one of the two turned off, the button is the other and has no arrow.
  const mainRecords = !offer.screenshot;
  const mainLabel = t(mainRecords ? "chat.capture.recording" : "chat.capture.screenshot");
  const blocked = mainRecords && Boolean(offer.recordingReason);
  return <span className="ch-capture" data-testid="chat-capture">
    <button type="button" className="ch-capture-main" aria-label={mainLabel} title={blocked ? offer.recordingReason : mainRecords ? mainLabel : t("chat.capture.screenshotHelp")}
      disabled={blocked} data-testid="chat-capture-main" onClick={mainRecords ? onRecording : onScreenshot}>
      {mainRecords ? <ScreenRecord size={24}/> : <Scissors className="ch-screenshot-icon" size={20}/>}
    </button>
    {offer.screenshot && offer.recording && <Popover className="ch-capture-more" label={t("chat.capture.more")} icon={<ChevronDown size={16}/>} align="start">
      <button type="button" onClick={onScreenshot}><Scissors className="ch-screenshot-icon" size={20}/>{t("chat.capture.screenshot")}</button>
      <button type="button" disabled={Boolean(offer.recordingReason)} title={offer.recordingReason} onClick={onRecording}><ScreenRecord size={20}/>{t("chat.capture.recording")}</button>
    </Popover>}
  </span>;
}

/** What the person chooses before the picker opens. */
export function RecordingOptions({ canNarrate, onStart, onCancel }: { canNarrate: boolean; onStart(options: { narrate: boolean; sound: boolean }): void; onCancel(): void }) {
  const t = useT();
  const [narrate, setNarrate] = useState(canNarrate);
  const [sound, setSound] = useState(true);
  return <div className="ch-capture-panel" role="group" aria-label={t("chat.capture.options")} data-testid="chat-recording-options">
    <ScreenRecord size={20} aria-hidden="true"/>
    <div className="ch-capture-choices">
      <label><input type="checkbox" checked={narrate} disabled={!canNarrate} onChange={(event) => setNarrate(event.target.checked)}/><span>{t("chat.capture.narrate")}</span></label>
      <label><input type="checkbox" checked={sound} onChange={(event) => setSound(event.target.checked)}/><span>{t("chat.capture.sound")}</span></label>
    </div>
    <span className="ch-grow"/>
    <button type="button" className="ch-capture-text" onClick={onCancel}>{t("chat.capture.cancel")}</button>
    <button type="button" className="ch-capture-go" autoFocus onClick={() => onStart({ narrate: narrate && canNarrate, sound })}>{t("chat.capture.start")}</button>
  </div>;
}

/** The countdown, the recording with its ways out, and the review of what was recorded. */
export function RecordingPanel({ state, onPause, onResume, onStop, onDiscard, onAdd, onAgain }: {
  state: Exclude<ScreenRecordingState, { phase: "idle" }>;
  onPause(): void; onResume(): void; onStop(): void; onDiscard(): void; onAdd(): void; onAgain(): void;
}) {
  const t = useT();
  if (state.phase === "failed") return <div className="ch-capture-panel" role="alert">
    <span>{t("chat.capture.problem.failed")}</span>
    <span className="ch-grow"/>
    <button type="button" className="ch-capture-text" onClick={onDiscard}>{t("chat.capture.cancel")}</button>
    <button type="button" className="ch-capture-outlined" onClick={onAgain}>{t("chat.capture.rerecord")}</button>
  </div>;
  if (state.phase === "starting") return <div className="ch-capture-panel" role="status" data-testid="chat-recording-starting">
    <ScreenRecord size={20} aria-hidden="true"/><span>{t("chat.capture.picking")}</span>
    <span className="ch-grow"/>
    <button type="button" className="ch-capture-text" onClick={onDiscard}>{t("chat.capture.cancel")}</button>
  </div>;
  if (state.phase === "countdown") return <div className="ch-capture-panel" role="status" data-testid="chat-recording-countdown">
    <span className="ch-capture-count" aria-hidden="true">{Math.min(COUNTDOWN_SECONDS, state.left)}</span>
    <span>{t("chat.capture.countdown", { seconds: state.left })}</span>
    <span className="ch-grow"/>
    <button type="button" className="ch-capture-text" onClick={onDiscard}>{t("chat.capture.cancel")}</button>
  </div>;
  if (state.phase === "recording") {
    const time = t("chat.capture.timer", { time: clock(state.seconds), limit: clock(state.maxSeconds) });
    return <div className={`ch-capture-panel live${state.paused ? " paused" : ""}`} role="group" aria-label={t("chat.capture.recording")} data-testid="chat-recording-bar">
      <span className="ch-capture-dot" aria-hidden="true"/>
      <span className="ch-capture-time" role="timer" aria-label={time}>{time}</span>
      {!state.narrated && <small>{t("chat.capture.silent")}</small>}
      <span className="ch-grow"/>
      {state.paused
        ? <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.resume")} title={t("chat.capture.resume")} onClick={onResume}><Play size={20}/></button>
        : <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.pause")} title={t("chat.capture.pause")} onClick={onPause}><Pause size={20}/></button>}
      <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.discard")} title={t("chat.capture.discard")} onClick={onDiscard}><Trash2 size={20}/></button>
      <button type="button" className="ch-capture-go ch-capture-stop" data-testid="chat-recording-stop" onClick={onStop}><StopCircle size={18}/>{t("chat.capture.stop")}</button>
    </div>;
  }
  const { recording } = state;
  return <div className="ch-capture-panel review" role="group" aria-label={t("chat.capture.review")} data-testid="chat-recording-review">
    <video src={state.url} controls playsInline preload="metadata" aria-label={t("chat.capture.review")}/>
    <div className="ch-capture-review">
      <strong>{t("chat.capture.review")}</strong>
      <small>{clock(recording.seconds)}{recording.width && recording.height ? ` · ${recording.width} × ${recording.height}` : ""}</small>
      {state.atLimit && <small role="status">{t("chat.capture.atLimit", { limit: clock(recording.seconds) })}</small>}
      <span className="ch-capture-actions">
        <button type="button" className="ch-capture-go" data-testid="chat-recording-add" onClick={onAdd}>{t("chat.capture.addToMessage")}</button>
        <button type="button" className="ch-capture-outlined" onClick={onAgain}>{t("chat.capture.rerecord")}</button>
        <button type="button" className="ch-capture-text" onClick={onDiscard}>{t("chat.capture.discard")}</button>
      </span>
    </div>
  </div>;
}

/*
 * The recording that follows the person (CHAT-168, CAP-003): while a screen recording is made, counted in or waits for
 * its review, the shell keeps this beside the routes, so that it stands at the foot of the page wherever the person
 * is. Where the composer it belongs to is shown, the composer's own panel says it all and this draws nothing.
 */
const RECORDING_SLOT = "chat/recording";

function RecordingDock() {
  const t = useT();
  const state = useSyncExternalStore(screenRecording.subscribe, screenRecording.state, screenRecording.state);
  const hidden = useSyncExternalStore(screenRecording.subscribe, screenRecording.inView, screenRecording.inView);
  if (state.phase === "idle" || hidden) return null;
  const back = <a className="ch-capture-dock-back" href={recordingHref(state)} title={t("chat.capture.back")}>
    <Maximize size={18} aria-hidden="true"/><span className="ch-capture-dock-label">{t("chat.capture.back")}</span>
  </a>;
  const discard = <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.discard")} title={t("chat.capture.discard")} onClick={() => screenRecording.discard()}><Trash2 size={20}/></button>;
  let body;
  if (state.phase === "failed") body = <span role="alert">{t("chat.capture.problem.failed")}</span>;
  else if (state.phase === "starting") body = <><ScreenRecord size={20} aria-hidden="true"/><span className="ch-capture-dock-text">{t("chat.capture.picking")}</span></>;
  else if (state.phase === "countdown") body = <><span className="ch-capture-count" aria-hidden="true">{Math.min(COUNTDOWN_SECONDS, state.left)}</span>
    <span className="ch-capture-dock-text">{t("chat.capture.countdown", { seconds: state.left })}</span></>;
  else if (state.phase === "recording") {
    const time = t("chat.capture.timer", { time: clock(state.seconds), limit: clock(state.maxSeconds) });
    body = <>
      <span className="ch-capture-dot" aria-hidden="true"/>
      <span className="ch-capture-time" role="timer" aria-label={time}>{time}</span>
      {state.paused
        ? <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.resume")} title={t("chat.capture.resume")} onClick={() => screenRecording.resume()}><Play size={20}/></button>
        : <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.pause")} title={t("chat.capture.pause")} onClick={() => screenRecording.pause()}><Pause size={20}/></button>}
    </>;
  } else body = <><ScreenRecord size={20} aria-hidden="true"/><span className="ch-capture-dock-text">{t("chat.capture.ready")}</span></>;
  return <section className={`ch-capture-panel ch-capture-dock${state.phase === "recording" && state.paused ? " paused" : ""}`} role="region" aria-label={t("chat.capture.recording")} data-testid="chat-recording-dock">
    {body}
    {discard}
    {back}
    {state.phase === "recording" && <button type="button" className="ch-capture-go ch-capture-stop" onClick={() => screenRecording.stop()}><StopCircle size={18}/>{t("chat.capture.stop")}</button>}
  </section>;
}

// One dock for the page, kept while there is a recording and let go when there is none.
if (typeof document !== "undefined") {
  let kept = false;
  const follow = () => {
    const idle = screenRecording.state().phase === "idle";
    if (!idle && !kept) { keep(RECORDING_SLOT, RECORDING_SLOT, <RecordingDock/>); kept = true; }
    else if (idle && kept) { release(RECORDING_SLOT, RECORDING_SLOT); kept = false; }
  };
  screenRecording.subscribe(follow);
  follow();
}
