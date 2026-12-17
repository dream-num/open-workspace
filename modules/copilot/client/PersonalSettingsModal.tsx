import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import {
  ChevronRight,
  Keyboard,
  Link,
  Mic,
  ShieldCheck,
  SlidersHorizontal,
  Users,
  Volume2,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { DEFAULT_VOICE_SHORTCUT, VOICE_SHORTCUT_OFF, type VoiceEnding, type VoiceState } from "@open-workspace/core/voice";
import { COPILOT_VOICE_USE } from "@open-workspace/copilot-contracts";
import { AgentSettings } from "./Agent";
import { Profile } from "./Profile";
import { Skills } from "./Skills";
import { chooseReading, refreshReading, useReading } from "./speech";
import { notifyVoiceConfigChanged, setShortcutRecording } from "./voice-config";
import { formatVoiceShortcut, isSingleModifierCode, shortcutFromKeyEvent, VOICE_SHORTCUT_PRESETS } from "./voice-shortcut";
import { isVoiceSoundEnabled, playVoiceCue, setVoiceSoundEnabled, subscribeVoiceSound } from "./voice-sound";

export type PersonalSettingsTab = "agent" | "profile" | "skills" | "voice" | "connected";

export interface PersonalSettingsModalProps {
  open?: PersonalSettingsTab;
  onClose: () => void;
}

interface NavItem {
  id: PersonalSettingsTab;
  label: string;
  Icon: ComponentType<{ size: number; filled?: boolean; "aria-hidden"?: boolean }>;
}

function VoiceSpeechSettings() {
  const t = useT();
  const reading = useReading();
  const soundCue = useSyncExternalStore(subscribeVoiceSound, isVoiceSoundEnabled, () => true);
  const [voice, setVoice] = useState<VoiceState>();
  const [languageDraft, setLanguageDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [recording, setRecording] = useState(false);
  const [shortcutError, setShortcutError] = useState("");
  const hadOtherKey = useRef(false);

  const loadVoice = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const state = await callCapability<VoiceState>("models.voice.get", { use: COPILOT_VOICE_USE });
      setVoice(state);
      setLanguageDraft(state.language ?? "");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadVoice();
    void refreshReading();
  }, [loadVoice]);

  const updateVoice = useCallback(async (values: { language?: string | null; ending?: VoiceEnding; silenceSeconds?: number; shortcut?: string | null }) => {
    setSaving(true);
    setStatus("");
    setError("");
    setShortcutError("");
    try {
      const next = await callCapability<VoiceState>("models.voice.set", { use: COPILOT_VOICE_USE, ...values });
      setVoice(next);
      setLanguageDraft(next.language ?? "");
      notifyVoiceConfigChanged(next);
      setStatus(t("copilot.settings.voice.saved"));
    } catch (failure) {
      setError(errorText(failure));
      void loadVoice();
    } finally {
      setSaving(false);
    }
  }, [loadVoice, t]);

  useEffect(() => {
    setShortcutRecording(recording);
    if (!recording) return;
    hadOtherKey.current = false;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(false);
        setShortcutError("");
        return;
      }
      if (!isSingleModifierCode(event.code)) {
        hadOtherKey.current = true;
        const captured = shortcutFromKeyEvent(event, "keydown", false);
        if (captured) {
          setRecording(false);
          void updateVoice({ shortcut: captured });
        } else {
          setShortcutError(t("copilot.settings.voice.shortcutInvalid"));
        }
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const captured = shortcutFromKeyEvent(event, "keyup", hadOtherKey.current);
      if (!captured) return;
      event.preventDefault();
      event.stopPropagation();
      setRecording(false);
      void updateVoice({ shortcut: captured });
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      setShortcutRecording(false);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [recording, t, updateVoice]);

  const currentShortcut = voice?.shortcut ?? DEFAULT_VOICE_SHORTCUT;
  const isCustomShortcut = !(VOICE_SHORTCUT_PRESETS as readonly string[]).includes(currentShortcut);
  const formattedShortcut = currentShortcut === VOICE_SHORTCUT_OFF
    ? t("copilot.settings.voice.shortcutOff")
    : formatVoiceShortcut(currentShortcut);
  const speechModelReady = voice?.state === "ready" && voice.engine === "server";

  return <div className="cp-settings-pane">
    <section className="cp-settings-section" aria-label={t("copilot.settings.voice.dictationTitle")}>
      <div className="cp-settings-section-head">
        <h3><Mic size={18} aria-hidden/>{t("copilot.settings.voice.dictationTitle")}</h3>
        <p className="cp-intro">{t("copilot.settings.voice.dictationIntro")}</p>
      </div>
      {loading && !voice && <p className="cp-in-effect" role="status">{t("copilot.loading")}</p>}
      {voice?.state === "unavailable" && voice.reason && <p className="cp-settings-note" role="note">{voice.reason}</p>}
      {voice && <div className="cp-settings-form">
        <div className="cp-field">
          <label htmlFor="cp-voice-language">{t("workspace.voice.language")}</label>
          <input
            id="cp-voice-language"
            value={languageDraft}
            maxLength={35}
            disabled={saving}
            placeholder={t("copilot.settings.voice.languagePlaceholder")}
            onChange={(event) => setLanguageDraft(event.target.value)}
            onBlur={() => {
              const trimmed = languageDraft.trim();
              if (trimmed !== (voice.language ?? "")) void updateVoice({ language: trimmed || null });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                const trimmed = languageDraft.trim();
                if (trimmed !== (voice.language ?? "")) void updateVoice({ language: trimmed || null });
              }
            }}
          />
          <p className="cp-in-effect">{t("copilot.settings.voice.languageHint")}</p>
        </div>

        <div className="cp-field">
          <label htmlFor="cp-voice-ending">{t("workspace.voice.ending")}</label>
          <SelectControl
            id="cp-voice-ending"
            value={voice.ending}
            disabled={saving || !voice.may.ending}
            onChange={(event) => void updateVoice({ ending: event.target.value as VoiceEnding })}
          >
            <option value="review">{t("workspace.voice.review")}</option>
            <option value="send">{t("workspace.voice.send")}</option>
          </SelectControl>
          {!voice.may.ending && <p className="cp-in-effect">{t("copilot.read.locked")}</p>}
        </div>

        <div className="cp-field">
          <label htmlFor="cp-voice-silence">{t("workspace.voice.silence")}</label>
          <SelectControl
            id="cp-voice-silence"
            value={voice.silenceSeconds}
            disabled={saving || !voice.may.silence}
            onChange={(event) => void updateVoice({ silenceSeconds: Number(event.target.value) })}
          >
            <option value={0}>{t("workspace.voice.never")}</option>
            {Array.from({ length: 10 }, (_, index) => index + 1).map((seconds) => (
              <option key={seconds} value={seconds}>{t("copilot.settings.voice.seconds", { count: seconds })}</option>
            ))}
          </SelectControl>
          {!voice.may.silence && <p className="cp-in-effect">{t("copilot.read.locked")}</p>}
        </div>
      </div>}
      {status && <p className="cp-outcome" role="status">{status}</p>}
      {error && <p className="cp-error" role="alert">{error}</p>}
    </section>

    <section className="cp-settings-section" aria-label={t("copilot.settings.voice.summonTitle")}>
      <div className="cp-settings-section-head">
        <h3><Keyboard size={18} aria-hidden/>{t("copilot.settings.voice.summonTitle")}</h3>
        <p className="cp-intro">{t("copilot.settings.voice.summonIntro")}</p>
      </div>
      {voice && !speechModelReady && (
        <p className="cp-settings-note" role="note">{t("copilot.settings.voice.summonNeedsModel")}</p>
      )}
      {voice && <div className="cp-settings-form">
        <div className="cp-field">
          <label htmlFor="cp-voice-shortcut">{t("copilot.settings.voice.shortcutLabel")}</label>
          <SelectControl
            id="cp-voice-shortcut"
            value={currentShortcut}
            disabled={saving || recording}
            onChange={(event) => void updateVoice({ shortcut: event.target.value })}
          >
            <option value={DEFAULT_VOICE_SHORTCUT}>{t("copilot.settings.voice.shortcutDefault", { key: formatVoiceShortcut(DEFAULT_VOICE_SHORTCUT) })}</option>
            <option value="ShiftRight">{formatVoiceShortcut("ShiftRight")}</option>
            <option value="Alt+Space">{formatVoiceShortcut("Alt+Space")}</option>
            <option value="Control+Period">{formatVoiceShortcut("Control+Period")}</option>
            {isCustomShortcut && <option value={currentShortcut}>{formatVoiceShortcut(currentShortcut)}</option>}
            <option value={VOICE_SHORTCUT_OFF}>{t("copilot.settings.voice.shortcutOff")}</option>
          </SelectControl>
          <div className="cp-shortcut-row">
            <kbd className="cp-shortcut-kbd">{formattedShortcut}</kbd>
            <button
              type="button"
              className="cp-chip"
              disabled={saving}
              aria-pressed={recording}
              onClick={() => { setShortcutError(""); setRecording((prev) => !prev); }}
            >
              {recording ? t("copilot.settings.voice.shortcutListening") : t("copilot.settings.voice.shortcutRecord")}
            </button>
            {currentShortcut !== DEFAULT_VOICE_SHORTCUT && !recording && (
              <button
                type="button"
                className="cp-chip"
                disabled={saving}
                onClick={() => void updateVoice({ shortcut: null })}
              >
                {t("copilot.settings.voice.shortcutReset")}
              </button>
            )}
          </div>
          <p className="cp-in-effect">{t("copilot.settings.voice.shortcutHint")}</p>
          {shortcutError && <p className="cp-error" role="alert">{shortcutError}</p>}
        </div>

        <label className="cp-settings-toggle-row">
          <input
            type="checkbox"
            checked={soundCue}
            onChange={(event) => {
              const next = event.target.checked;
              setVoiceSoundEnabled(next);
              if (next) playVoiceCue("start");
            }}
          />
          <span className="cp-settings-toggle-text">
            <span>{t("copilot.settings.voice.soundCue")}</span>
            <small>{t("copilot.settings.voice.soundCueHint")}</small>
          </span>
        </label>
      </div>}
    </section>

    <section className="cp-settings-section" aria-label={t("copilot.settings.voice.readingTitle")}>
      <div className="cp-settings-section-head">
        <h3><Volume2 size={18} aria-hidden/>{t("copilot.settings.voice.readingTitle")}</h3>
        <p className="cp-intro">{t("copilot.settings.voice.readingIntro")}</p>
      </div>
      {reading.available?.state === "unavailable" && (
        <p className="cp-settings-note" role="note">{reading.available.reason ?? t("copilot.read.unavailable")}</p>
      )}
      {reading.choice ? <label className="cp-settings-toggle-row">
        <input
          type="checkbox"
          checked={reading.choice.readAloud}
          disabled={!reading.choice.may.readAloud}
          onChange={(event) => void chooseReading(event.target.checked)}
        />
        <span className="cp-settings-toggle-text">
          <span>{t("copilot.read.always")}</span>
          {!reading.choice.may.readAloud && <small>{t("copilot.read.locked")}</small>}
        </span>
      </label> : <p className="cp-in-effect" role="status">{t("copilot.loading")}</p>}
    </section>
  </div>;
}

function ConnectedAccessSettings({ onClose }: { onClose: () => void }) {
  const t = useT();
  const cards = [
    {
      href: "#/copilot",
      Icon: Link,
      title: t("copilot.settings.connected.connectorsTitle"),
      description: t("copilot.settings.connected.connectorsDesc"),
    },
    {
      href: "#/agents",
      Icon: AgentEntryMark,
      title: t("copilot.settings.connected.agentsTitle"),
      description: t("copilot.settings.connected.agentsDesc"),
    },
    {
      href: "#/security",
      Icon: ShieldCheck,
      title: t("copilot.settings.connected.securityTitle"),
      description: t("copilot.settings.connected.securityDesc"),
    },
    {
      href: "#/onboarding",
      Icon: Users,
      title: t("copilot.settings.connected.onboardingTitle"),
      description: t("copilot.settings.connected.onboardingDesc"),
    },
  ];

  return <div className="cp-settings-pane">
    <section className="cp-settings-section" aria-label={t("copilot.settings.tab.connected")}>
      <div className="cp-settings-section-head">
        <h3>{t("copilot.settings.tab.connected")}</h3>
        <p className="cp-intro">{t("copilot.settings.connected.intro")}</p>
      </div>
      <div className="cp-settings-links">
        {cards.map(({ href, Icon, title, description }) => (
          <a key={href} href={href} className="cp-settings-link-card" onClick={onClose}>
            <span className="cp-settings-link-icon" aria-hidden="true"><Icon size={20}/></span>
            <span className="cp-settings-link-body">
              <strong>{title}</strong>
              <span>{description}</span>
            </span>
            <ChevronRight size={18} aria-hidden className="cp-settings-link-arrow"/>
          </a>
        ))}
      </div>
    </section>
  </div>;
}

export function PersonalSettingsModal({ open, onClose }: PersonalSettingsModalProps) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const titleId = useId();
  const [tab, setTab] = useState<PersonalSettingsTab>(open ?? "agent");

  useEffect(() => {
    if (open) setTab(open);
  }, [open]);

  useEffect(() => {
    if (!modelsConfigured && tab === "skills") setTab("agent");
  }, [modelsConfigured, tab]);

  if (!open) return null;

  const youItems: NavItem[] = [
    { id: "agent", label: t("copilot.settings.tab.agent"), Icon: AgentEntryMark },
    { id: "profile", label: t("copilot.settings.tab.profile"), Icon: SlidersHorizontal },
    ...(modelsConfigured ? [{ id: "skills" as const, label: t("copilot.settings.tab.skills"), Icon: AgentEntryMark }] : []),
  ];

  const inputAccessItems: NavItem[] = [
    { id: "voice", label: t("copilot.settings.tab.voice"), Icon: Mic },
    { id: "connected", label: t("copilot.settings.tab.connected"), Icon: ShieldCheck },
  ];

  const renderNavGroup = (heading: string, items: NavItem[]) => (
    <div className="cp-settings-nav-group">
      <p className="cp-settings-nav-heading">{heading}</p>
      {items.map(({ id, label, Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={tab === id}
          className="cp-settings-nav-item"
          onClick={() => setTab(id)}
        >
          <Icon size={18} filled={tab === id} aria-hidden/>
          <span>{label}</span>
        </button>
      ))}
    </div>
  );

  return <Modal className="cp-settings-modal" labelledBy={titleId} onClose={onClose}>
    <header className="cp-settings-header">
      <h2 id={titleId}>{t("copilot.settings.title")}</h2>
      <button type="button" className="cp-icon" aria-label={t("copilot.close")} title={t("copilot.close")} onClick={onClose}>
        <X size={20} aria-hidden/>
      </button>
    </header>
    <div className="cp-settings-body">
      <nav className="cp-settings-nav" role="tablist" aria-orientation="vertical" aria-label={t("copilot.settings.categories")}>
        {renderNavGroup(t("copilot.settings.group.you"), youItems)}
        {renderNavGroup(t("copilot.settings.group.inputAccess"), inputAccessItems)}
      </nav>
      <div className="cp-settings-content" role="tabpanel">
        {tab === "agent" && <AgentSettings/>}
        {tab === "profile" && <div className="cp-settings-pane"><Profile/></div>}
        {tab === "skills" && modelsConfigured && <div className="cp-settings-pane"><Skills/></div>}
        {tab === "voice" && <VoiceSpeechSettings/>}
        {tab === "connected" && <ConnectedAccessSettings onClose={onClose}/>}
      </div>
    </div>
  </Modal>;
}
