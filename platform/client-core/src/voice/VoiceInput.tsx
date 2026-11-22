import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { insertTranscript, type VoiceEnding, type VoiceState } from "@open-workspace/core/voice";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { Mic, Send, Settings, Stop, X } from "../ui/icons";
import { listen, type ListeningSession, type VoicePhase } from "./session";
import "./voice.css";

export interface VoiceInputProps {
  use: string;
  editor: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  /** The composer sends or keeps the complete edited input through its ordinary path. */
  onText(text: string, ending: VoiceEnding, cursor: number): void;
  language?: string;
  hints?: string[];
  encrypted?: boolean;
}

export function VoiceInput({ use, editor, onText, language, hints, encrypted }: VoiceInputProps) {
  const t = useT();
  const [settings, setSettings] = useState<VoiceState>();
  const [phase, setPhase] = useState<VoicePhase>();
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const active = useRef<ListeningSession | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ x: number; y: number; at: number } | undefined>(undefined);
  const suppressClick = useRef(false);
  const revision = useRef(0);
  const selected = useRef({ value: "", from: 0, to: 0 });
  const resume = useRef(onText);
  resume.current = onText;

  const refresh = useCallback(async () => {
    const version = ++revision.current;
    const next = await callCapability<VoiceState>("models.voice.get", { use, encrypted }).catch(() => undefined);
    if (version === revision.current) setSettings(next);
    return next;
  }, [use, encrypted]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { revision.current++; active.current?.cancel(); active.current = undefined; window.removeEventListener("focus", refresh); };
  }, [refresh]);
  const blocked = settings?.state !== "ready";
  const reason = settings?.reason ?? t("workspace.voice.unavailable");
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘+Shift+S" : "Ctrl+Shift+S";

  function apply(spoken: string, ending: VoiceEnding, lang?: string) {
    const input = editor.current;
    if (!input || !spoken.trim()) return;
    const saved = selected.current;
    const changed = saved.value !== input.value;
    const from = changed ? input.selectionStart ?? input.value.length : saved.from;
    const to = changed ? input.selectionEnd ?? from : saved.to;
    const result = insertTranscript(input.value.slice(0, from), input.value.slice(to), spoken, lang ?? language);
    resume.current(result.text, ending, result.cursor);
    if (ending === "review") requestAnimationFrame(() => { input.focus(); input.setSelectionRange(result.cursor, result.cursor); });
  }
  function reset() {
    active.current = undefined;
    setPhase(undefined);
    setText("");
    setLevel(0);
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
    active.current = listen({ use, encrypted, language, hints }, {
      phase(value) {
        setPhase(value);
        setStatus(value === "starting" ? t("workspace.voice.starting") : value === "listening" ? t("workspace.voice.listening") : t("workspace.voice.transcribing"));
      },
      meter(time, loudness) { setSeconds(Math.floor(time)); setLevel(loudness); },
      words: setText,
      result(spoken, ending, lang, reachedLimit) {
        reset();
        apply(spoken, ending, lang);
        setStatus(reachedLimit ? t("workspace.voice.limit") : !spoken.trim() ? t("workspace.voice.empty") : ending === "send" ? t("workspace.voice.sent") : t("workspace.voice.reviewed"));
      },
      failed(problem, draft, detail) {
        reset();
        if (draft) apply(draft, "review");
        const reasons = { permission: t("workspace.voice.permission"), microphone: t("workspace.voice.microphone"),
          interrupted: t("workspace.voice.interrupted"), connection: t("workspace.voice.connection"), unavailable: t("workspace.voice.unavailable") };
        setStatus(detail ?? reasons[problem]);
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
    if (!owner || (owner !== editor.current && !root.current?.contains(owner))) return;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyS") { event.preventDefault(); begin(); }
    else if (active.current && event.key === "Escape") { event.preventDefault(); cancel(); }
    else if (active.current && focused === editor.current && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); active.current.stop("send"); }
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
      setSettings(await callCapability<VoiceState>("models.voice.set", { use, ...values }));
      setStatus("");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : reason);
      void refresh();
    }
  }
  const label = phase ? t("workspace.voice.stop") : t("workspace.voice.start");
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
      onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } begin(); }}>
      <Mic aria-hidden="true" size={22} />
    </button>
    {!phase && settings && <details className="ow-voice-settings">
      <summary aria-label={t("workspace.voice.settings")} title={t("workspace.voice.settings")}><Settings aria-hidden="true" size={18} /></summary>
      <div>
        <label>{t("workspace.voice.language")}<input key={settings.language} defaultValue={settings.language ?? ""} maxLength={35}
          onBlur={event => { if (event.target.value !== (settings.language ?? "")) void change({ language: event.target.value || null }); }} /></label>
        <label>{t("workspace.voice.ending")}<select value={settings.ending} disabled={!settings.may.ending}
          onChange={event => void change({ ending: event.target.value as VoiceEnding })}>
          <option value="review">{t("workspace.voice.review")}</option><option value="send">{t("workspace.voice.send")}</option>
        </select></label>
        <label>{t("workspace.voice.silence")}<select value={settings.silenceSeconds} disabled={!settings.may.silence}
          onChange={event => void change({ silenceSeconds: Number(event.target.value) })}>
          <option value={0}>{t("workspace.voice.never")}</option>
          {Array.from({ length: 10 }, (_, index) => index + 1).map(n => <option key={n} value={n}>{n}</option>)}
        </select></label>
      </div>
    </details>}
    {phase && <>
      <span className="ow-voice-meter" aria-hidden="true"><i style={{ transform: `scaleY(${Math.min(1, .15 + level * 5)})` }} /></span>
      <span className="ow-voice-time" aria-hidden="true">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
      <span className="ow-voice-words" aria-live="off">{text}</span>
      <button type="button" aria-label={t("workspace.voice.cancel")} onClick={cancel}><X aria-hidden="true" size={18} /></button>
      <button type="button" aria-label={t("workspace.voice.review")} disabled={phase === "transcribing"} onClick={() => active.current?.stop("review")}><Stop aria-hidden="true" size={20} /></button>
      <button type="button" className="ow-voice-send" aria-label={t("workspace.voice.send")} disabled={phase === "transcribing"} onClick={() => active.current?.stop("send")}><Send aria-hidden="true" size={19} /></button>
    </>}
    <span className="ow-voice-status" role="status" aria-live="polite" aria-atomic="true">{status || (settings && blocked ? reason : "")}</span>
  </div>;
}

export default VoiceInput;
