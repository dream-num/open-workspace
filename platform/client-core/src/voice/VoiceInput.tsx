import { SelectControl } from "../ui/Select";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { insertTranscript, type VoiceEnding, type VoiceEngine, type VoiceState } from "@open-workspace/core/voice";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { Mic, Send, Settings, SpeechToText, Stop, X } from "../ui/icons";
import { deviceRecognizers, installDeviceLanguage, type DeviceRecognizers } from "./device";
import { listen, type ListeningSession, type VoicePhase } from "./session";
import { loadSkinPart } from "../interface";

void loadSkinPart("voice");

/**
 * What was said, within the text handed to the composer: the words as they were recognized, where they stand in that
 * text, the language they were spoken in, and whether the organization has this use's transcripts tidied before
 * they are sent (VOI-013). A composer that tidies sends `said` alone to the tidying capability (VOICE_TIDY in the
 * voice protocol), never what was typed around it, and puts the answer in its place.
 */
export interface VoiceHeard { said: string; start: number; end: number; language?: string; tidy: boolean }

export interface VoiceInputProps {
  use: string;
  editor: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  /** The visible editor that owns keyboard focus when the plain input mirrors its selection. */
  richEditor?: RefObject<HTMLElement | null>;
  /** The composer sends or keeps the complete edited input through its ordinary path. */
  onText(text: string, ending: VoiceEnding, cursor: number, heard: VoiceHeard): void;
  language?: string;
  hints?: string[];
  encrypted?: boolean;
  /** Whether to show the inline voice settings trigger in the composer. Defaults to true. */
  showSettings?: boolean;
  /** Additional controls for composers that expose inline settings. */
  children?: ReactNode;
  /** Separate dictation action, available only with a configured model. Always inserts an editable draft. */
  dictation?: {
    label: string;
    editor: RefObject<HTMLElement | null>;
    selected: boolean;
    onAvailable(available: boolean): void;
  };
}

const WAVEFORM_BARS = [0.45, 0.85, 1, 0.72, 0.52] as const;

// A rolling history of 40 ms microphone frames. Compact inputs keep their five-bar instantaneous meter.
const quiet = Array<number>(32).fill(.14);
const compact = WAVEFORM_BARS.map(() => .18);

export function useVoiceMeter(mode: "history" | "compact") {
  const initial = mode === "history" ? quiet : compact;
  const [levels, setLevels] = useState(initial);
  function measure(level: number) {
    if (mode === "history") setLevels(previous => [...previous.slice(1), Math.min(1, .14 + Math.sqrt(level) * 2)]);
    else setLevels(WAVEFORM_BARS.map(weight => Math.min(1, .18 + level * 5 * weight)));
  }
  function bars() {
    return levels.map((height, index) => <i key={index} style={{ transform: `scaleY(${height})` }}/>);
  }
  return { measure, bars, reset: () => setLevels(initial) };
}

export function VoiceInput({ use, editor, richEditor, onText, language, hints, encrypted, showSettings = true, children, dictation }: VoiceInputProps) {
  const t = useT();
  const [settings, setSettings] = useState<VoiceState>();
  const [phase, setPhase] = useState<VoicePhase>();
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const [seconds, setSeconds] = useState(0);
  const meter = useVoiceMeter(dictation ? "history" : "compact");
  // What this browser can recognize by itself, for the language spoken: asked before the server is, which chooses.
  const [own, setOwn] = useState<DeviceRecognizers & { language: string }>();
  const [installing, setInstalling] = useState(false);
  const engine = useRef<VoiceEngine | undefined>(undefined);
  const active = useRef<ListeningSession | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ x: number; y: number; at: number } | undefined>(undefined);
  const suppressClick = useRef(false);
  const revision = useRef(0);
  const selected = useRef({ value: "", from: 0, to: 0 });
  const resume = useRef(onText);
  resume.current = onText;

  const spoken = useRef<string | undefined>(undefined);
  // The recognizers last found, for a session started right after a refresh, before the component has drawn again.
  const found = useRef<DeviceRecognizers["recognizers"]>([]);
  const dictate = Boolean(dictation);
  const refresh = useCallback(async () => {
    const version = ++revision.current;
    // Check the administrator's model without offering browser fallbacks. An encrypted editor must
    // additionally qualify for on-device recognition and never starts a server session.
    if (dictate) {
      const model = await callCapability<VoiceState>("models.voice.get", { use }).catch(() => undefined);
      if (version !== revision.current) return;
      const ready = model?.state === "ready" && model.engine === "server";
      if (!ready || !encrypted) {
        found.current = [];
        setSettings(ready ? model : undefined);
        return ready ? model : undefined;
      }
    }
    const ask = async (speaking: string) => {
      const has = { ...await deviceRecognizers(speaking), language: speaking };
      const state = await callCapability<VoiceState>("models.voice.get", { use, encrypted, ...(has.recognizers.length ? { recognizers: has.recognizers } : {}) }).catch(() => undefined);
      return { found: has, state };
    };
    let { found: here, state: next } = await ask(language ?? spoken.current ?? navigator.language);
    // The person's own language for voice input is the server's to say; the pack is checked again for it.
    if (!language && next?.language && next.language !== here.language) ({ found: here, state: next } = await ask(next.language));
    if (version === revision.current) {
      spoken.current = next?.language ?? spoken.current;
      found.current = here.recognizers;
      setOwn(here);
      setSettings(next);
    }
    return next;
  }, [use, encrypted, language, dictate]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { revision.current++; active.current?.cancel(); active.current = undefined; window.removeEventListener("focus", refresh); };
  }, [refresh]);
  const blocked = settings?.state !== "ready";
  const onAvailable = dictation?.onAvailable;
  useLayoutEffect(() => {
    onAvailable?.(!blocked);
    return () => onAvailable?.(false);
  }, [blocked, onAvailable]);
  // Read when the words arrive, which is after the listening began: an administrator's change holds for them.
  const tidies = useRef(false);
  tidies.current = Boolean(settings?.tidy) && !encrypted;
  // The pack for this language can be fetched to the device, and the organization allows the device to listen.
  const pack = own?.pack && settings?.engines.includes("device") ? own : undefined;
  // Where only the device may listen, the missing pack is the reason, and fetching it the way out.
  const reason = blocked && pack && settings?.refusal === "device_only"
    ? t("workspace.voice.packNeeded", { language: pack.language })
    : settings?.reason ?? t("workspace.voice.unavailable");
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘+Shift+S" : "Ctrl+Shift+S";

  function apply(spoken: string, ending: VoiceEnding, lang?: string) {
    const input = editor.current;
    if (!input || !spoken.trim()) return;
    const saved = selected.current;
    const changed = saved.value !== input.value;
    const from = changed ? input.selectionStart ?? input.value.length : saved.from;
    const to = changed ? input.selectionEnd ?? from : saved.to;
    const result = insertTranscript(input.value.slice(0, from), input.value.slice(to), spoken, lang ?? language);
    const said = spoken.trim();
    const spokenIn = lang ?? language;
    resume.current(result.text, ending, result.cursor, { said, start: result.cursor - said.length, end: result.cursor, ...(spokenIn ? { language: spokenIn } : {}), tidy: tidies.current });
    if (ending === "review" && !richEditor?.current && !dictation?.editor.current) requestAnimationFrame(() => { input.focus(); input.setSelectionRange(result.cursor, result.cursor); });
  }
  function reset() {
    active.current = undefined;
    setPhase(undefined);
    setText("");
    meter.reset();
    setSeconds(0);
  }
  function cancel() {
    if (!active.current) return;
    active.current.cancel();
    reset();
    setStatus(t("workspace.voice.cancelled"));
  }
  function begin() {
    if (active.current) { active.current.stop(); return; }
    if (blocked) {
      void refresh().then(next => {
        if (!root.current || active.current) return;
        if (next?.state === "ready") beginCapture();
        else setStatus(next?.reason ?? reason);
      });
      return;
    }
    beginCapture();
  }
  function beginCapture() {
    const input = editor.current;
    if (!input) return;
    const from = input.selectionStart ?? input.value.length;
    selected.current = { value: input.value, from, to: input.selectionEnd ?? from };
    setStatus("");
    engine.current = undefined;
    active.current = listen({ use, encrypted, language, hints, reviewOnly: dictate, ...(found.current.length ? { recognizers: found.current } : {}) }, {
      engine(value) { engine.current = value; },
      phase(value) {
        setPhase(value);
        // Where the person is heard is said with the state: on this device, or by the browser maker's service.
        const listening = engine.current === "device" ? t("workspace.voice.listeningDevice") : engine.current === "vendor" ? t("workspace.voice.listeningVendor") : t("workspace.voice.listening");
        setStatus(value === "starting" ? t("workspace.voice.starting") : value === "listening" ? listening : t("workspace.voice.transcribing"));
      },
      meter(time, loudness) { setSeconds(Math.floor(time)); meter.measure(loudness); },
      words: setText,
      result(spoken, ending, lang, reachedLimit) {
        reset();
        apply(spoken, ending, lang);
        setStatus(reachedLimit ? t("workspace.voice.limit") : !spoken.trim() ? t("workspace.voice.empty") : ending === "send" ? t("workspace.voice.sent") : dictate ? "" : t("workspace.voice.reviewed"));
      },
      failed(problem, draft, detail) {
        reset();
        if (draft) apply(draft, "review");
        const reasons = { permission: t("workspace.voice.permission"), microphone: t("workspace.voice.microphone"),
          interrupted: t("workspace.voice.interrupted"), connection: t("workspace.voice.connection"), unavailable: t("workspace.voice.unavailable"),
          device: t("workspace.voice.deviceFailed") };
        setStatus(detail ?? reasons[problem]);
        // The pack may have gone, or the organization's switch: the microphone says so before the next try.
        if (problem === "device") void refresh();
      },
    });
  }

  const lastFocused = useRef<Element | null>(null);
  const handleKey = useRef<(event: KeyboardEvent) => void>(() => {});
  handleKey.current = event => {
    if (event.isComposing || event.repeat || event.defaultPrevented) return;
    const focused = document.activeElement;
    // Chrome can return focus to the document after its microphone notification. Keep the active
    // composer's Stop and Cancel shortcuts until another control receives focus.
    const owner = active.current && focused === document.body ? lastFocused.current : focused;
    const inEditor = owner === editor.current || owner === richEditor?.current || owner === dictation?.editor.current;
    if (!owner || !root.current || (!inEditor && !root.current.contains(owner))) return;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyS") {
      // Another composer action, such as recording an audio message, may have taken over the row.
      if (!root.current.querySelector("button")?.getClientRects().length) return;
      event.preventDefault();
      begin();
    }
    else if (active.current && event.key === "Escape") { event.preventDefault(); cancel(); }
    else if (active.current && inEditor && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); active.current.stop("send"); }
  };
  useEffect(() => {
    const rememberFocus = () => {
      if (document.activeElement !== document.body) lastFocused.current = document.activeElement;
    };
    rememberFocus();
    document.addEventListener("focusin", rememberFocus);
    const key = (event: KeyboardEvent) => handleKey.current(event);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("focusin", rememberFocus);
    };
  }, []);

  async function change(values: { language?: string | null; ending?: VoiceEnding; silenceSeconds?: number }) {
    try {
      const changed = await callCapability<VoiceState>("models.voice.set", { use, ...values });
      setStatus("");
      // Another language may have another pack on this device, and the answer above was given without this
      // browser's recognizers: where there are any, the state is asked again with them.
      if (own?.recognizers.length || values.language !== undefined) await refresh(); else setSettings(changed);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : reason);
      void refresh();
    }
  }
  /** Fetches the language's pack to this device, which the person asked for by pressing the button. */
  async function install() {
    if (!pack || installing) return;
    setInstalling(true);
    setStatus(t("workspace.voice.installing", { language: pack.language }));
    const done = await installDeviceLanguage(pack.language);
    if (!root.current) return;
    setInstalling(false);
    setStatus(done ? "" : t("workspace.voice.installFailed"));
    await refresh();
  }
  if (dictation && (blocked || !dictation.selected) && !phase) return null;
  const label = phase ? t("workspace.voice.stop") : dictation?.label ?? t("workspace.voice.start");
  return <div ref={root} className="ow-voice">
    <button type="button" className="ow-voice-mic" aria-label={label} aria-pressed={Boolean(phase)} aria-keyshortcuts="Control+Shift+S Meta+Shift+S"
      aria-disabled={!phase && blocked} title={blocked ? reason : `${label} (${shortcut})`}
      onFocus={() => { if (!active.current) void refresh(); }}
      onPointerDown={event => {
        if (event.pointerType !== "touch") { suppressClick.current = false; return; }
        if (active.current || blocked) return;
        gesture.current = { x: event.clientX, y: event.clientY, at: performance.now() };
        event.currentTarget.setPointerCapture(event.pointerId);
        suppressClick.current = true;
        begin();
      }}
      onPointerMove={event => {
        const held = gesture.current;
        if (!held) return;
        if (held.x - event.clientX >= 55) { gesture.current = undefined; cancel(); }
        else if (held.y - event.clientY >= 55) gesture.current = undefined;
      }}
      onPointerUp={() => {
        const held = gesture.current;
        gesture.current = undefined;
        setTimeout(() => { suppressClick.current = false; }, 0);
        if (held && performance.now() - held.at >= 320) active.current?.stop("send");
      }}
      onPointerCancel={() => { if (gesture.current) cancel(); gesture.current = undefined; suppressClick.current = false; }}
      // A finger held on the microphone speaks; it does not ask for the browser's menu, which would end the hold.
      onContextMenu={event => { if (gesture.current) event.preventDefault(); }}
      onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } begin(); }}>
      {dictate ? <SpeechToText aria-hidden="true" size={24} /> : <Mic aria-hidden="true" size={24} />}
    </button>
    {showSettings && !dictate && !phase && (settings || children) && <details className="ow-voice-settings">
      <summary aria-label={t("workspace.voice.settings")} title={t("workspace.voice.settings")}><Settings aria-hidden="true" size={24} /></summary>
      <div>
        {settings && <><label>{t("workspace.voice.language")}<input key={settings.language} defaultValue={settings.language ?? ""} maxLength={35}
          onBlur={event => { if (event.target.value !== (settings.language ?? "")) void change({ language: event.target.value || null }); }} /></label>
        <label>{t("workspace.voice.ending")}<SelectControl value={settings.ending} disabled={!settings.may.ending}
          onChange={event => void change({ ending: event.target.value as VoiceEnding })}>
          <option value="review">{t("workspace.voice.review")}</option><option value="send">{t("workspace.voice.send")}</option>
        </SelectControl></label>
        <label>{t("workspace.voice.silence")}<SelectControl value={settings.silenceSeconds} disabled={!settings.may.silence}
          onChange={event => void change({ silenceSeconds: Number(event.target.value) })}>
          <option value={0}>{t("workspace.voice.never")}</option>
          {Array.from({ length: 10 }, (_, index) => index + 1).map(n => <option key={n} value={n}>{n}</option>)}
        </SelectControl></label>
        {pack && <button type="button" className="ow-voice-install" disabled={installing} onClick={() => void install()}>
          {installing ? t("workspace.voice.installing", { language: pack.language }) : t("workspace.voice.install", { language: pack.language })}
        </button>}</>}
        {children}
      </div>
    </details>}
    {phase && <>
      <span className="ow-voice-meter" aria-hidden="true">{meter.bars()}</span>
      <span className="ow-voice-time" aria-hidden="true">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
      <span className="ow-voice-words" aria-live="off">{text}</span>
      <button type="button" aria-label={t("workspace.voice.cancel")} onClick={cancel}><X aria-hidden="true" size={18} /></button>
      <button type="button" className="ow-voice-stop" aria-label={t("workspace.voice.review")} disabled={phase === "transcribing"} onClick={() => active.current?.stop("review")}><Stop aria-hidden="true" size={dictate ? 24 : 20} filled={dictate} /></button>
      {!dictate && <button type="button" className="ow-voice-send" aria-label={t("workspace.voice.send")} disabled={phase === "transcribing"} onClick={() => active.current?.stop("send")}><Send aria-hidden="true" size={20} /></button>}
    </>}
    <span className="ow-voice-status" role="status" aria-live="polite" aria-atomic="true">{status || (settings && blocked ? reason : "")}</span>
  </div>;
}

// A live conversation uses the same microphone, provider grants and device recognition as the composer.
export { listen, type ListeningSession } from "./session";
export { deviceRecognizers } from "./device";

export default VoiceInput;
