import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { AiReportProblemMenu } from "@open-workspace/client-core/AiReportProblemItem";
import { CapabilityRefusal, callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ClosedCaption, Globe, Volume2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { CallLiveMessage, Caption, SpokenInterpretation } from "@open-workspace/core/call-agent";
import { LIVE_TRANSLATION_LANGUAGES, type CallTranslationState } from "@open-workspace/core/call-translation";
import { createCaptionStore } from "./call/captions";
import type { ParticipantView } from "@open-workspace/core/call";
import { AgentFaceOf } from "./AgentTile";
import { Avatar } from "./common";

/*
 * Captions, live translation and private spoken interpretation in a call (MA2, MA11; AGH-113, AGH-195 to AGH-197,
 * AGH-303; docs/design/agent-host.md, sections 7 and 15; docs/ui/meet.md, Captions):
 * - A person turns captions on for themselves without telling anyone else.
 * - Each participant independently picks a target language for translated captions (or original language) and
 *   optionally enables private spoken interpretation audio, marked as machine interpretation, while the speaker's
 *   own remote audio stays low beneath it.
 * - Translated captions keep the original spoken words one click away ("Show original"), and the kept meeting
 *   transcript always preserves what was said in the original spoken language (AGH-197).
 */

/** Names a capability's id, which looks like a message id and is not one (as Chat's api.ts does). */
const capability = (id: string) => id;
const CAPTIONS_SET = capability("meet.captions.set");
const CAPTIONS_LIST = capability("meet.captions.list");
const TRANSLATION_GET = capability("meet.translation.get");
const TRANSLATION_SET = capability("meet.translation.set");
const TRANSLATION_CAPTIONS = capability("meet.translation.captions");

/** Whether the person may turn captions on now, and why not, as the capability's own availability says. */
async function captionsAvailability() {
  const response = await fetch(routes.capabilities, { cache: "no-store" });
  if (!response.ok) return undefined;
  const entry = (await response.json() as CatalogEntry[]).find((each) => each.id === CAPTIONS_SET);
  // The catalog's free-form diagnostic can be in a different language from this call.
  switch (entry?.availability.state) {
    case "ready": return undefined;
    case "not_enabled": return "meet.captions.off";
    case "not_configured": return "meet.captions.setup";
    default: return "meet.captions.unavailable";
  }
}

const languageLabel = (tag?: string) => {
  if (!tag) return undefined;
  const lower = tag.toLowerCase();
  const exact = LIVE_TRANSLATION_LANGUAGES.find((entry) => entry.tag.toLowerCase() === lower);
  if (exact) return exact.label;
  const base = lower.split("-")[0];
  return LIVE_TRANSLATION_LANGUAGES.find((entry) => entry.tag.toLowerCase() === base)?.label ?? tag;
};

export interface CallCaptions {
  on: boolean;
  busy: boolean;
  /** Why captions cannot be turned on now; `undefined` when they can. */
  why?: string;
  captions: readonly Caption[];
  /** Current per-listener live translation and spoken interpretation state from the server. */
  translation?: CallTranslationState;
  translationBusy: boolean;
  /** Target caption language chosen by this listener, or undefined for original language. */
  language?: string;
  /** Whether private spoken interpretation is enabled for this listener alone. */
  interpretation: boolean;
  /** How many private spoken interpretation segments have been delivered to this listener during this call. */
  interpretationCount: number;
  /** True while a private spoken interpretation audio clip is actively playing. */
  interpretationPlaying: boolean;
  /** The call's live messages, from the call's media session. */
  live(messages: CallLiveMessage[]): void;
  toggle(): Promise<void>;
  refreshTranslation(): Promise<void>;
  setLanguage(language: string | null): Promise<void>;
  setInterpretation(on: boolean): Promise<void>;
}

const permanentRefusal = (error: unknown) =>
  error instanceof CapabilityRefusal && (error.code === "not_configured" || error.code === "not_enabled" || error.code === "unsupported" || error.code === "forbidden");

export function useCallCaptions(call: string | undefined, onProblem?: (message: string | undefined) => void): CallCaptions {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [store] = useState(() => createCaptionStore());
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string>();
  const [translation, setTranslation] = useState<CallTranslationState>();
  const [translationBusy, setTranslationBusy] = useState(false);
  const [interpretationCount, setInterpretationCount] = useState(0);
  const [interpretationPlaying, setInterpretationPlaying] = useState(false);

  const reading = useRef(false);
  reading.current = on;
  const interpreting = useRef(false);
  interpreting.current = Boolean(translation?.interpretation);
  const lastPosition = useRef(0);

  // Sequential private audio player for machine spoken interpretation (AGH-196).
  const audioQueue = useRef<SpokenInterpretation[]>([]);
  const activeAudio = useRef<HTMLAudioElement | null>(null);
  const playedIds = useRef<Set<string>>(new Set());

  const stopAudio = useCallback(() => {
    audioQueue.current = [];
    const current = activeAudio.current;
    if (current) {
      current.pause();
      current.src = "";
      activeAudio.current = null;
    }
    setInterpretationPlaying(false);
  }, []);

  const playNext = useCallback(() => {
    if (activeAudio.current || !interpreting.current) return;
    const next = audioQueue.current.shift();
    if (!next) { setInterpretationPlaying(false); return; }
    setInterpretationPlaying(true);
    if (typeof Audio === "undefined") {
      setInterpretationPlaying(false);
      return;
    }
    const element = new Audio(`data:${next.mediaType};base64,${next.audio}`);
    activeAudio.current = element;
    const finish = () => {
      if (activeAudio.current === element) activeAudio.current = null;
      if (interpreting.current && audioQueue.current.length) playNext();
      else setInterpretationPlaying(false);
    };
    element.addEventListener("ended", finish, { once: true });
    element.addEventListener("error", finish, { once: true });
    void element.play().catch(finish);
  }, []);

  const captions = useSyncExternalStore(store.subscribe, store.state, store.state);

  const refreshTranslation = useCallback(async () => {
    if (!call) return;
    try {
      const next = await callCapability<CallTranslationState>(TRANSLATION_GET, { call });
      setTranslation(next);
      if (!next.interpretation) stopAudio();
    } catch {
      // Leave translation state unset if the capability is unavailable.
    }
  }, [call, stopAudio]);

  useEffect(() => {
    if (!call) {
      setTranslation(undefined);
      lastPosition.current = 0;
      playedIds.current.clear();
      stopAudio();
      return;
    }
    let active = true;
    void captionsAvailability().then((reason) => { if (active) setWhy(reason === undefined ? undefined : tRef.current(reason)); }, () => undefined);
    void refreshTranslation();
    return () => { active = false; };
  }, [call, refreshTranslation, stopAudio]);

  // A line that was final a while ago goes, as in Google Meet's band.
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => store.expire(), 1000);
    return () => window.clearInterval(timer);
  }, [on, store]);

  // Gap recovery for final captions via the caption list capability while captions are on (docs/design/agent-host.md, section 7).
  useEffect(() => {
    if (!call || !on) return;
    let active = true;
    const sync = async () => {
      try {
        const answer = await callCapability<{ captions: Caption[]; position: number }>(CAPTIONS_LIST, { call, after: lastPosition.current });
        if (!active || !reading.current) return;
        for (const caption of answer.captions) {
          store.add(caption);
          if (caption.position !== undefined && caption.position > lastPosition.current) lastPosition.current = caption.position;
        }
        if (answer.position > lastPosition.current) lastPosition.current = answer.position;
      } catch {
        // Live signaling remains primary; ignore transient sync errors.
      }
    };
    void sync();
    const timer = window.setInterval(() => { if (!document.hidden) void sync(); }, 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [call, on, store]);

  useEffect(() => () => { store.clear(); stopAudio(); }, [store, call, stopAudio]);

  const live = useCallback((messages: CallLiveMessage[]) => {
    for (const message of messages) {
      if (message.type === "caption" && reading.current) {
        store.add(message.caption);
        if (message.caption.final && message.caption.position !== undefined && message.caption.position > lastPosition.current) {
          lastPosition.current = message.caption.position;
        }
      } else if (message.type === "interpretation" && interpreting.current) {
        const key = `${message.interpretation.captionId}:${message.interpretation.language}`;
        if (playedIds.current.has(key)) continue;
        playedIds.current.add(key);
        setInterpretationCount((count) => count + 1);
        audioQueue.current.push(message.interpretation);
        playNext();
      }
    }
  }, [store, playNext]);

  const toggle = useCallback(async () => {
    if (!call) return;
    setBusy(true);
    onProblem?.(undefined);
    try {
      const answer = await callCapability<{ on: boolean }>(CAPTIONS_SET, { call, on: !reading.current });
      setOn(answer.on);
      if (!answer.on) store.clear();
    } catch (error) {
      const message = errorText(error);
      // Permanent refusals disable the button with the reason; transient failures notify and allow retrying.
      if (permanentRefusal(error) || !onProblem) setWhy(message);
      onProblem?.(message);
    } finally { setBusy(false); }
  }, [call, onProblem, store]);

  const setLanguage = useCallback(async (language: string | null) => {
    if (!call) return;
    setTranslationBusy(true);
    onProblem?.(undefined);
    try {
      const next = await callCapability<CallTranslationState>(TRANSLATION_SET, { call, language });
      setTranslation(next);
      if (!next.interpretation) stopAudio();
      // Re-translate any already visible final captions immediately so the band reflects the chosen language.
      if (reading.current && store.state().some((each) => each.final)) {
        const refreshed = language
          ? await callCapability<{ captions: Caption[]; position: number }>(TRANSLATION_CAPTIONS, { call, language }).catch(() => undefined)
          : await callCapability<{ captions: Caption[]; position: number }>(CAPTIONS_LIST, { call }).catch(() => undefined);
        if (refreshed) {
          for (const caption of refreshed.captions) store.add(caption);
        }
      }
    } catch (error) {
      onProblem?.(errorText(error));
    } finally { setTranslationBusy(false); }
  }, [call, onProblem, stopAudio, store]);

  const setInterpretation = useCallback(async (enabled: boolean) => {
    if (!call) return;
    setTranslationBusy(true);
    onProblem?.(undefined);
    try {
      const next = await callCapability<CallTranslationState>(TRANSLATION_SET, { call, interpretation: enabled });
      setTranslation(next);
      if (!next.interpretation) stopAudio();
    } catch (error) {
      onProblem?.(errorText(error));
    } finally { setTranslationBusy(false); }
  }, [call, onProblem, stopAudio]);

  return {
    on, busy, why, captions,
    translation, translationBusy,
    language: translation?.language,
    interpretation: Boolean(translation?.interpretation),
    interpretationCount, interpretationPlaying,
    live, toggle, refreshTranslation, setLanguage, setInterpretation,
  };
}

/** Preview the language controls on hover. Click, keyboard and touch keep them open for editing. */
export function CaptionTranslationControl({ captions, open, onOpenChange }: {
  captions: CallCaptions;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const t = useT();
  const id = useId();
  const [preview, setPreview] = useState(false);
  const timer = useRef<number>(undefined);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const visible = open || preview;
  const close = useCallback((restoreFocus: boolean) => {
    window.clearTimeout(timer.current);
    setPreview(false);
    onOpenChange(false);
    if (restoreFocus) trigger.current?.focus();
  }, [onOpenChange]);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!visible) return;
    const outside = (event: Event) => {
      if (!wrap.current?.contains(event.target as Node)) close(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(Boolean(wrap.current?.contains(document.activeElement)));
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [visible, close]);

  // The hover preview uses the existing snapshot. Refresh only on explicit open.
  useEffect(() => {
    if (!open) return;
    // The caption band's language chip is outside this group. Enter its tab order without stealing hover focus.
    if (!wrap.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    void captions.refreshTranslation();
  }, [open, captions.refreshTranslation]);

  const state = captions.translation;
  const translatorReady = state?.translation.state === "ready";
  const speechReady = state?.spokenInterpretation.state === "ready";
  let translatorReason: string | undefined;
  if (state && !translatorReady) {
    if (state.translation.state === "not_enabled") translatorReason = t("meet.translation.off");
    else if (state.translation.state === "not_configured") translatorReason = t("meet.translation.unavailable");
    else translatorReason = t("meet.translation.unavailableNow");
  }
  let speechReason: string | undefined;
  if (translatorReason) speechReason = t("meet.translation.required");
  else if (state && !speechReady) {
    speechReason = t(state.spokenInterpretation.state === "not_enabled"
      ? "meet.translation.speechOff" : "meet.translation.interpretationUnavailable");
  } else if (!captions.language) speechReason = t("meet.translation.chooseLanguageFirst");

  const active = captions.on || captions.interpretation;
  const buttonLabel = t("meet.translation.button");
  const toggleLabel = t(captions.on ? "meet.captions.turnOff" : "meet.captions.turnOn");
  const why = captions.on ? undefined : captions.why;
  return <div className="mc-translation-wrap" ref={wrap}
    onPointerEnter={event => {
      if (event.pointerType !== "mouse" || open) return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setPreview(true), 200);
    }}
    onPointerLeave={() => {
      window.clearTimeout(timer.current);
      if (!open) setPreview(false);
    }}>
    <button type="button" ref={trigger} className={`mc-button ${active ? "on" : ""}`}
      aria-label={buttonLabel} aria-haspopup="dialog" aria-expanded={visible} aria-controls={visible ? id : undefined}
      data-testid="caption-translation-button" data-ow-custom-tooltip=""
      onClick={() => {
        window.clearTimeout(timer.current);
        setPreview(false);
        onOpenChange(!open);
      }}>
      <ClosedCaption size={24} filled={active}/>
    </button>
    {visible && <div className="mc-translation-popover" id={id} role="dialog" aria-label={t("meet.translation.title")}
      data-testid="caption-translation-popover" onPointerDown={() => onOpenChange(true)}>
      <div className="mc-translation-head">
        <h3>{t("meet.translation.title")}</h3>
        <button type="button" className="mc-translation-close" aria-label={t("meet.close")} onClick={() => close(true)}>
          <X size={20}/>
        </button>
      </div>
      <button type="button" className="mc-caption-toggle" aria-pressed={captions.on} disabled={!!why || captions.busy}
        aria-description={why} onClick={() => { void captions.toggle(); close(true); }}>
        <ClosedCaption size={20} filled={captions.on}/>{toggleLabel}
      </button>
      {why && <p className="mc-translation-hint">{why}</p>}
      <div className="mc-translation-field">
        <label htmlFor="mc-translation-select">{t("meet.translation.targetLanguage")}</label>
        <SelectControl
          id="mc-translation-select"
          data-testid="caption-translation-language"
          aria-label={t("meet.translation.targetLanguage")}
          value={captions.language ?? ""}
          disabled={captions.translationBusy || (!translatorReady && !captions.language)}
          onChange={(event) => {
            const value = event.target.value;
            void captions.setLanguage(value ? value : null);
          }}
        >
          <option value="">{t("meet.translation.originalLanguage")}</option>
          {LIVE_TRANSLATION_LANGUAGES.map((entry) => (
            <option key={entry.tag} value={entry.tag}>{entry.label}</option>
          ))}
        </SelectControl>
        {translatorReason && <p className="mc-translation-why" role="status" data-testid="caption-translation-why">{translatorReason}</p>}
      </div>
      <div className="mc-translation-field">
        <label className="mc-translation-switch">
          <span><Volume2 size={18}/>{t("meet.translation.interpretation")}</span>
          <input
            type="checkbox"
            role="switch"
            data-testid="spoken-interpretation-toggle"
            aria-label={t("meet.translation.interpretation")}
            checked={captions.interpretation}
            disabled={captions.translationBusy || (!captions.interpretation && (!speechReady || !captions.language))}
            onChange={(event) => void captions.setInterpretation(event.target.checked)}
          />
        </label>
        <p className={speechReason ? "mc-translation-why" : "mc-translation-hint"} data-testid="spoken-interpretation-why">
          {speechReason ?? t("meet.translation.interpretationHint")}
        </p>
      </div>
      <p className="mc-translation-note">{t("meet.translation.transcriptNote")}</p>
    </div>}
  </div>;
}

/**
 * The band above the controls: each line with its speaker's 40px picture, the name in 500 16px and the words in
 * 400 24px white (docs/ui/meet.md, Captions). When translated for this listener, shows the translated words with a
 * one-click "Show original" disclosure keeping the original spoken words one step away (AGH-195, HAT-68).
 */
export function CaptionBand({ captions, names, participants, targetLanguage, interpretation, interpretationCount, interpretationPlaying, onOpenTranslation }: {
  captions: readonly Caption[];
  names: ReadonlyMap<string, string>;
  participants?: ReadonlyMap<string, ParticipantView>;
  targetLanguage?: string;
  interpretation?: boolean;
  interpretationCount?: number;
  interpretationPlaying?: boolean;
  onOpenTranslation?(): void;
}) {
  const t = useT();
  const [shownOriginals, setShownOriginals] = useState<Record<string, boolean>>({});
  const showHeader = Boolean(targetLanguage || interpretation);
  if (!captions.length && !interpretation) return null;

  const toggleOriginal = (id: string) => setShownOriginals((prev) => ({ ...prev, [id]: !prev[id] }));

  return <section className="mc-captions" aria-label={t("meet.captions.region")} aria-live="polite">
    {showHeader && <div className="mc-captions-head">
      {targetLanguage && (
        <button type="button" className="mc-caption-chip" data-testid="caption-language-chip" onClick={onOpenTranslation}>
          <Globe size={14}/>
          <span>{t("meet.translation.activeChip", { language: languageLabel(targetLanguage) ?? targetLanguage })}</span>
        </button>
      )}
      {interpretation && (
        <span
          className="mc-interpretation-badge"
          role="status"
          data-testid="machine-interpretation-badge"
          data-count={interpretationCount ?? 0}
          data-playing={interpretationPlaying ? "true" : "false"}
        >
          <Volume2 size={14}/>
          <span>{t("meet.translation.machineBadge")}</span>
        </span>
      )}
    </div>}
    {captions.map((caption) => {
      const name = names.get(caption.participant) ?? t("meet.captions.unknown");
      const translated = caption.translation;
      const expanded = Boolean(shownOriginals[caption.id]);
      const participant = participants?.get(caption.participant);
      return <div key={caption.id} className="mc-caption" data-final={caption.final ? "true" : undefined} data-translated={translated ? "true" : undefined}>
        {participant?.kind === "agent"
          ? <AgentFaceOf person={participant} size={40} still/>
          : <Avatar id={participant?.user.id} name={name} picture={participant?.user.picture} size={40}/>}
        <div className="mc-caption-body">
          <span className="mc-caption-name">
            {name}
            {caption.byAgent && <span className="mc-caption-ai">{t("meet.captions.ai")}</span>}
            {caption.final && <AiReportProblemMenu outputId={caption.id} outputKind={translated ? "live_translation" : "caption"} placement="top"/>}
          </span>
          {translated ? <>
            <p className="mc-caption-text" lang={translated.language}>{translated.text}</p>
            <div className="mc-caption-original-row">
              <button
                type="button"
                className="mc-caption-original-toggle"
                aria-expanded={expanded}
                data-testid="caption-original-toggle"
                onClick={() => toggleOriginal(caption.id)}
              >
                {expanded ? t("meet.translation.hideOriginal") : t("meet.translation.showOriginal")}
              </button>
              {expanded && <p className="mc-caption-original" lang={caption.language} data-testid="caption-original-text">{caption.text}</p>}
            </div>
          </> : (
            <p className="mc-caption-text" lang={caption.language}>{caption.text}</p>
          )}
        </div>
      </div>;
    })}
  </section>;
}
