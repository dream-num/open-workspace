import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeSession, useSession } from "@open-workspace/client-core/account";
import { appById, appName } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { registerPanelHold, setPanelHoldHint, setPanelVoiceState } from "@open-workspace/client-core/panels";
import { describeSurface, focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { Lock, LockOpen, Send, X } from "@open-workspace/client-core/ui/icons";
import type { ListeningSession, VoicePhase, VoiceProblem } from "@open-workspace/client-core/voice";
import { COPILOT_VOICE_USE, DEFAULT_VOICE_SHORTCUT, VOICE_SHORTCUT_OFF, VOICE_TIDY, type VoiceState, type VoiceTidied } from "@open-workspace/core/voice";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useAgent } from "./agent-store";
import { useAvailability } from "./availability";
import { say } from "./store";
import { isShortcutRecording, onVoiceConfigChanged } from "./voice-config";
import { formatVoiceContext } from "./voice-context";
import { createVoiceHoldController, formatVoiceShortcut } from "./voice-shortcut";
import { playVoiceCue, warmVoiceAudio } from "./voice-sound";
import "./voice-summon.css";

type SummonUiPhase = "idle" | "starting" | "listening" | "locked" | "transcribing" | "polishing" | "handoff";

const WAVEFORM_WEIGHTS = [0.42, 0.78, 1, 0.84, 0.94, 0.68, 0.44] as const;
const BLOCKED_ROUTE_PATTERN = /^#\/(setup|onboarding|welcome|authorize|device|end-session|first-day|join|recover)(?:[/?]|$)/;

function isBlockedRoute(): boolean {
  return typeof window !== "undefined" && BLOCKED_ROUTE_PATTERN.test(window.location.hash);
}

function anotherVoiceActive(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(".ow-voice-meter, .cp-call"));
}

function readContextLabel(t: ReturnType<typeof useT>): string {
  const surface = describeSurface();
  const tabTitle = typeof document !== "undefined" ? document.title.split(" - ")[0]?.trim() ?? "" : "";
  const app = appById(surface.moduleId);
  const appLabel = app ? appName(app) : "";
  return formatVoiceContext(surface, {
    tabTitle,
    appLabel,
    format: {
      contextRange: (label, detail) => t("copilot.voiceSummon.contextRange", { label, detail }),
      selectedText: () => t("copilot.voiceSummon.selectedText"),
      selectedElement: () => t("copilot.voiceSummon.selectedElement"),
      contextFiles: (count) => t("copilot.voiceSummon.contextFiles", { count }),
    },
  });
}

/**
 * Global push-to-talk secretary summon overlay (Form A: bottom-center floating AI capsule).
 * Active only when the member has an active workspace secretary AND the organization has a
 * configured server speech model (voice state is ready on the server engine).
 * Supports both holding the customizable keyboard shortcut (default Right Option / Alt) and
 * long-pressing the top-right 4-point star header button; releasing sends straight to the secretary.
 */
export default function VoiceSummon() {
  const t = useT();
  const who = useSession();
  const { agent } = useAgent();
  const available = useAvailability();
  const [voice, setVoice] = useState<VoiceState>();
  const [uiPhase, setUiPhase] = useState<SummonUiPhase>("idle");
  const [words, setWords] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [contextLabel, setContextLabel] = useState("");
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "error" }>();
  const [liveStatus, setLiveStatus] = useState("");

  const controllerRef = useRef<ReturnType<typeof createVoiceHoldController> | undefined>(undefined);
  const sessionRef = useRef<ListeningSession | undefined>(undefined);
  const voiceRef = useRef<VoiceState | undefined>(undefined);
  const phaseRef = useRef<SummonUiPhase>("idle");
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const handoffTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tokenRef = useRef(0);
  const enabledRef = useRef(false);
  const refreshRevision = useRef(0);
  const voiceModuleRef = useRef<typeof import("@open-workspace/client-core/voice") | undefined>(undefined);

  voiceRef.current = voice;
  phaseRef.current = uiPhase;

  const eligible = Boolean(who?.principal?.workspace && who.modelsConfigured && agent?.state === "active" && available === null);
  const refresh = useCallback(async () => {
    const rev = ++refreshRevision.current;
    if (!eligible) { setVoice(undefined); return; }
    try {
      // Strictly check configured server speech model (no device/vendor recognizers).
      const state = await callCapability<VoiceState>("models.voice.get", { use: COPILOT_VOICE_USE });
      if (rev === refreshRevision.current) setVoice(state);
    } catch {
      if (rev === refreshRevision.current) setVoice(undefined);
    }
  }, [eligible]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    // Admin can change model roles or feature switches without changing the session identity.
    const stopSession = subscribeSession(refresh);
    const stopConfig = onVoiceConfigChanged((updated) => {
      if (updated && updated.use === COPILOT_VOICE_USE) { refreshRevision.current++; setVoice(updated); }
      else void refresh();
    });
    window.addEventListener("focus", onFocus);
    return () => {
      refreshRevision.current++;
      stopConfig();
      stopSession();
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh, who?.principal?.workspace?.id]);

  const enabled = eligible && voice?.state === "ready" && voice.engine === "server";
  enabledRef.current = enabled;

  // Warm and cache the shared voice chunk once quick voice summon is eligible, keeping the initial entry bundle untouched.
  useEffect(() => {
    if (!enabled || voiceModuleRef.current) return;
    void import("@open-workspace/client-core/voice").then((mod) => {
      voiceModuleRef.current = mod;
    }, () => undefined);
  }, [enabled]);

  // Advertise the active hold shortcut in the top-right star button tooltip whenever quick voice summon is ready.
  useEffect(() => {
    if (!enabled) {
      setPanelHoldHint("copilot", undefined);
      return;
    }
    const shortcut = voice?.shortcut ?? DEFAULT_VOICE_SHORTCUT;
    const hint = shortcut === VOICE_SHORTCUT_OFF
      ? t("copilot.voiceSummon.tooltipHintHoldOnly")
      : t("copilot.voiceSummon.tooltipHint", { key: formatVoiceShortcut(shortcut) });
    setPanelHoldHint("copilot", hint);
  }, [enabled, voice?.shortcut, t]);

  // Keep the selection detail in the capsule live while listening or locked in hands-free mode.
  useEffect(() => {
    if (uiPhase !== "starting" && uiPhase !== "listening" && uiPhase !== "locked") return;
    const sync = () => setContextLabel(readContextLabel(t));
    sync();
    const timer = window.setInterval(sync, 800);
    return () => window.clearInterval(timer);
  }, [uiPhase, t]);

  const showNotice = useCallback((text: string, tone: "info" | "error" = "info") => {
    clearTimeout(noticeTimerRef.current);
    setNotice({ text, tone });
    setLiveStatus(text);
    noticeTimerRef.current = setTimeout(() => setNotice(undefined), 4200);
  }, []);

  const resetUi = useCallback(() => {
    controllerRef.current?.reset();
    clearTimeout(handoffTimerRef.current);
    sessionRef.current = undefined;
    setUiPhase("idle");
    setWords("");
    setSeconds(0);
    setLevel(0);
    setContextLabel("");
    setPanelVoiceState("copilot", "idle");
  }, []);

  const cancelCapture = useCallback((announce = true) => {
    tokenRef.current++;
    sessionRef.current?.cancel();
    resetUi();
    if (announce) {
      playVoiceCue("cancel");
      setLiveStatus(t("workspace.voice.cancelled"));
    }
  }, [resetUi, t]);

  const finishCapture = useCallback(() => {
    const active = sessionRef.current;
    if (!active) {
      tokenRef.current++;
      resetUi();
      return;
    }
    setUiPhase("transcribing");
    setPanelVoiceState("copilot", "polishing");
    setLiveStatus(t("workspace.voice.transcribing"));
    active.stop("send");
  }, [resetUi, t]);

  const beginCapture = useCallback(() => {
    if (!enabledRef.current || sessionRef.current || isBlockedRoute() || isShortcutRecording() || anotherVoiceActive()) return;
    clearTimeout(noticeTimerRef.current);
    clearTimeout(handoffTimerRef.current);
    warmVoiceAudio();
    setNotice(undefined);
    setWords("");
    setSeconds(0);
    setLevel(0);
    setContextLabel(readContextLabel(t));
    setUiPhase("starting");
    setPanelVoiceState("copilot", "listening");
    setLiveStatus(t("workspace.voice.starting"));

    const runToken = ++tokenRef.current;
    let startCuePlayed = false;
    const startWithVoice = (voiceModule: typeof import("@open-workspace/client-core/voice")) => {
      if (runToken !== tokenRef.current) return;
      voiceModuleRef.current = voiceModule;
      const currentVoice = voiceRef.current;
      sessionRef.current = voiceModule.listen({
        use: COPILOT_VOICE_USE,
        ...(currentVoice?.language ? { language: currentVoice.language } : {}),
      }, {
        phase(value: VoicePhase) {
          if (runToken !== tokenRef.current) return;
          if (value === "starting") {
            setUiPhase("starting");
            setLiveStatus(t("workspace.voice.starting"));
          } else if (value === "listening") {
            if (!startCuePlayed) {
              startCuePlayed = true;
              playVoiceCue("start");
            }
            setUiPhase((prev) => (prev === "locked" ? "locked" : "listening"));
            setLiveStatus(t("workspace.voice.listening"));
          } else {
            setUiPhase("transcribing");
            setPanelVoiceState("copilot", "polishing");
            setLiveStatus(t("workspace.voice.transcribing"));
          }
        },
        meter(elapsed, loudness) {
          if (runToken !== tokenRef.current) return;
          setSeconds(Math.floor(elapsed));
          setLevel(loudness);
        },
        words(spoken) {
          if (runToken !== tokenRef.current) return;
          setWords(spoken);
        },
        result(spoken, ending, lang, reachedLimit) {
          if (runToken !== tokenRef.current) return;
          sessionRef.current = undefined;
          const trimmed = spoken.trim();
          if (!trimmed) {
            playVoiceCue("cancel");
            resetUi();
            showNotice(t("workspace.voice.empty"), "info");
            return;
          }
          if (reachedLimit || ending === "review") {
            resetUi();
            focusSecretaryComposer(trimmed);
            showNotice(t(reachedLimit ? "workspace.voice.limit" : "workspace.voice.reviewed"), "info");
            return;
          }
          const finishAndDispatch = (finalText: string) => {
            if (runToken !== tokenRef.current) return;
            playVoiceCue("send");
            setWords(finalText);
            setUiPhase("handoff");
            setLiveStatus(t("workspace.voice.sent"));
            void say(finalText, "voice");
            focusSecretaryComposer("");
            handoffTimerRef.current = setTimeout(() => {
              if (runToken === tokenRef.current) resetUi();
            }, 240);
          };

          if (voiceRef.current?.tidy) {
            setUiPhase("polishing");
            setPanelVoiceState("copilot", "polishing");
            setLiveStatus(t("copilot.voiceSummon.polishing"));
            void callCapability<VoiceTidied>(VOICE_TIDY, {
              use: COPILOT_VOICE_USE,
              text: trimmed,
              ...(lang ? { language: lang } : {}),
            }).then(
              (tidied) => finishAndDispatch(tidied?.text?.trim() || trimmed),
              () => finishAndDispatch(trimmed),
            );
            return;
          }
          finishAndDispatch(trimmed);
        },
        failed(problem: VoiceProblem, draft, detail) {
          if (runToken !== tokenRef.current) return;
          playVoiceCue("cancel");
          resetUi();
          if (draft.trim()) focusSecretaryComposer(draft.trim());
          const reasons: Record<VoiceProblem, string> = {
            permission: t("workspace.voice.permission"),
            microphone: t("workspace.voice.microphone"),
            interrupted: t("workspace.voice.interrupted"),
            connection: t("workspace.voice.connection"),
            unavailable: t("workspace.voice.unavailable"),
            device: t("workspace.voice.deviceFailed"),
          };
          showNotice(detail ?? reasons[problem], "error");
        },
      });
    };

    if (voiceModuleRef.current) {
      startWithVoice(voiceModuleRef.current);
    } else {
      void import("@open-workspace/client-core/voice").then(startWithVoice, () => {
        if (runToken !== tokenRef.current) return;
        playVoiceCue("cancel");
        resetUi();
        showNotice(t("workspace.voice.unavailable"), "error");
      });
    }
  }, [resetUi, showNotice, t]);

  // Keep live callbacks in a ref so the hold controller is created once and never loses state on re-renders.
  const callbacksRef = useRef({
    onStart: () => {},
    onLock: () => {},
    onFinish: () => {},
    onCancel: () => {},
  });
  callbacksRef.current = {
    onStart: beginCapture,
    onLock: () => {
      setUiPhase("locked");
      setLiveStatus(t("copilot.voiceSummon.locked"));
    },
    onFinish: finishCapture,
    onCancel: () => cancelCapture(true),
  };

  if (!controllerRef.current) {
    controllerRef.current = createVoiceHoldController({
      getShortcut: () => voiceRef.current?.shortcut ?? DEFAULT_VOICE_SHORTCUT,
      canStart: () => enabledRef.current && phaseRef.current === "idle" && !sessionRef.current && !isBlockedRoute() && !isShortcutRecording() && !anotherVoiceActive(),
      isStarting: () => phaseRef.current === "starting",
      onStart: () => callbacksRef.current.onStart(),
      onLock: () => callbacksRef.current.onLock(),
      onFinish: () => callbacksRef.current.onFinish(),
      onCancel: () => callbacksRef.current.onCancel(),
    });
  }

  // Global keyboard push-to-talk listener.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const result = controllerRef.current?.onKeyDown(event);
      if (result?.preventDefault) { event.preventDefault(); event.stopPropagation(); }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const result = controllerRef.current?.onKeyUp(event);
      if (result?.preventDefault) event.preventDefault();
    };
    const onBlur = () => controllerRef.current?.onBlur();
    const onVisibility = () => {
      if (document.hidden) controllerRef.current?.onVisibilityHidden();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Register long-press on the top-right 4-point star header button across every skin pack.
  useEffect(() => registerPanelHold("copilot", {
    canHold: () => enabledRef.current && phaseRef.current === "idle" && !sessionRef.current && !isBlockedRoute() && !isShortcutRecording() && !anotherVoiceActive(),
    onHoldStart: () => controllerRef.current?.onPointerHold(),
    onHoldEnd: () => controllerRef.current?.onPointerEnd(false),
    onHoldCancel: () => controllerRef.current?.onPointerEnd(true),
  }), []);

  // Losing eligibility must revoke an in-flight capture, including a pending microphone grant.
  useEffect(() => {
    if (!enabled && (phaseRef.current !== "idle" || controllerRef.current?.state() !== "idle")) cancelCapture(false);
  }, [enabled, cancelCapture]);

  // Clean up on unmount.
  useEffect(() => () => {
    tokenRef.current++;
    clearTimeout(noticeTimerRef.current);
    clearTimeout(handoffTimerRef.current);
    controllerRef.current?.reset();
    sessionRef.current?.cancel();
    sessionRef.current = undefined;
    setPanelVoiceState("copilot", "idle");
    setPanelHoldHint("copilot", undefined);
  }, []);

  const isLocked = uiPhase === "locked";
  const isBusy = uiPhase === "transcribing" || uiPhase === "polishing" || uiPhase === "handoff";

  const phaseText = uiPhase === "starting"
    ? t("workspace.voice.starting")
    : uiPhase === "locked"
      ? t("copilot.voiceSummon.locked")
      : uiPhase === "transcribing"
        ? t("workspace.voice.transcribing")
        : uiPhase === "polishing"
          ? t("copilot.voiceSummon.polishing")
          : uiPhase === "handoff"
            ? t("copilot.voiceSummon.sending")
            : t("copilot.voiceSummon.listening");

  const hintText = isBusy
    ? t("copilot.voiceSummon.handoffHint")
    : isLocked
      ? t("copilot.voiceSummon.lockedHint")
      : agent?.name
        ? t("copilot.voiceSummon.holdHintNamed", { name: agent.name })
        : t("copilot.voiceSummon.holdHint");

  const lockAction = () => {
    if (isLocked) return;
    controllerRef.current?.lock();
  };

  const sendAction = () => {
    controllerRef.current?.reset();
    finishCapture();
  };

  const cancelAction = () => {
    controllerRef.current?.reset();
    cancelCapture(true);
  };

  const auraScale = Math.min(1.08, 1 + level * 0.45);

  return <>
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{liveStatus}</span>
    {uiPhase !== "idle" && <div className="cp-vs-root" role="region" aria-label={t("copilot.voiceSummon.title")} data-testid="voice-summon-capsule" data-phase={uiPhase}>
      <div className="cp-vs-stage">
        <div className="cp-vs-halo" aria-hidden="true" style={{ transform: `scale(${auraScale.toFixed(3)})` }}/>
        <div className="cp-vs-frame">
          <div className="cp-vs-inner">
            <div className="cp-vs-orb" aria-hidden="true">
              <span className="cp-vs-ripple"/>
              <span className="cp-vs-orb-ring"/>
              <span className="cp-vs-bubble cp-vs-bubble-a"/>
              <span className="cp-vs-bubble cp-vs-bubble-b"/>
              <span className="cp-vs-bubble cp-vs-bubble-c"/>
              <span className="cp-vs-orb-core">
                <span className="cp-vs-star"><AgentEntryMark size={22}/></span>
              </span>
            </div>

            <div className="cp-vs-body">
              <div className="cp-vs-meta">
                <span className="cp-vs-phase">{phaseText}</span>
                <span className="cp-vs-wave" aria-hidden="true">
                  {WAVEFORM_WEIGHTS.map((weight, index) => (
                    <i key={index} style={{ transform: `scaleY(${isBusy ? 0.24 : Math.min(1, 0.2 + level * 4.8 * weight)})` }}/>
                  ))}
                </span>
                <span className="cp-vs-time" aria-hidden="true">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
                {contextLabel && <span className="cp-vs-context" title={contextLabel}>{contextLabel}</span>}
              </div>
              <p className="cp-vs-words" aria-live="off">{words}</p>
              <p className="cp-vs-hint">{hintText}</p>
            </div>

            <div className="cp-vs-actions">
              {!isBusy && <button
                type="button"
                className="cp-vs-btn"
                aria-label={t("copilot.voiceSummon.lock")}
                title={t("copilot.voiceSummon.lock")}
                aria-pressed={isLocked}
                onClick={lockAction}
              >
                {isLocked ? <Lock size={16} aria-hidden/> : <LockOpen size={16} aria-hidden/>}
              </button>}
              <button
                type="button"
                className="cp-vs-btn"
                aria-label={t("workspace.voice.cancel")}
                title={t("workspace.voice.cancel")}
                onClick={cancelAction}
              >
                <X size={16} aria-hidden/>
              </button>
              <button
                type="button"
                className="cp-vs-btn cp-vs-btn-send"
                aria-label={t("workspace.voice.send")}
                title={t("workspace.voice.send")}
                disabled={isBusy}
                onClick={sendAction}
              >
                <Send size={16} aria-hidden/>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>}
    {uiPhase === "idle" && notice && <div className="cp-vs-root" data-testid="voice-summon-notice">
      <div className="cp-vs-notice" role={notice.tone === "error" ? "alert" : "status"} data-tone={notice.tone}>
        <p>{notice.text}</p>
        <button type="button" className="cp-vs-btn" aria-label={t("copilot.dismiss")} title={t("copilot.dismiss")} onClick={() => setNotice(undefined)}>
          <X size={16} aria-hidden/>
        </button>
      </div>
    </div>}
  </>;
}
