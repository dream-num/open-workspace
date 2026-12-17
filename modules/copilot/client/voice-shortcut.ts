import { DEFAULT_VOICE_SHORTCUT, normalizeVoiceShortcut, VOICE_SHORTCUT_OFF } from "@open-workspace/core/voice";

/** Minimum hold duration before push-to-talk activates, preventing accidental single taps. */
export const VOICE_HOLD_THRESHOLD_MS = 220;

/** Curated shortcut presets offered in Copilot Voice settings (in addition to custom key recording). */
export const VOICE_SHORTCUT_PRESETS = [
  DEFAULT_VOICE_SHORTCUT,
  "ShiftRight",
  "Alt+Space",
  "Control+Period",
  VOICE_SHORTCUT_OFF,
] as const;

export interface KeyEventLike {
  code: string;
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
}

const SINGLE_MODIFIERS = new Set([
  "AltRight", "AltLeft", "ShiftRight", "ShiftLeft", "ControlRight", "ControlLeft", "MetaRight", "MetaLeft",
]);

const MODIFIER_CODES = new Set([
  ...SINGLE_MODIFIERS,
  "Alt", "Shift", "Control", "Meta",
]);

export const isSingleModifierCode = (code: string): boolean => SINGLE_MODIFIERS.has(code);

export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

const KEY_LABELS: Record<string, string> = {
  Space: "Space",
  Period: ".",
  Comma: ",",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

function formatKeyCode(code: string): string {
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return KEY_LABELS[code] ?? code;
}

/** Formats a normalized shortcut descriptor for display on macOS or Windows/Linux. */
export function formatVoiceShortcut(shortcut: string, mac = isApplePlatform()): string {
  const normalized = normalizeVoiceShortcut(shortcut) ?? DEFAULT_VOICE_SHORTCUT;
  if (normalized === VOICE_SHORTCUT_OFF) return "";
  if (normalized === "AltRight") return mac ? "Right ⌥" : "Right Alt";
  if (normalized === "AltLeft") return mac ? "Left ⌥" : "Left Alt";
  if (normalized === "ShiftRight") return mac ? "Right ⇧" : "Right Shift";
  if (normalized === "ShiftLeft") return mac ? "Left ⇧" : "Left Shift";
  if (normalized === "ControlRight") return mac ? "Right ⌃" : "Right Ctrl";
  if (normalized === "ControlLeft") return mac ? "Left ⌃" : "Left Ctrl";
  if (normalized === "MetaRight") return mac ? "Right ⌘" : "Right Win";
  if (normalized === "MetaLeft") return mac ? "Left ⌘" : "Left Win";
  if (!normalized.includes("+")) return formatKeyCode(normalized);
  const parts = normalized.split("+");
  const key = formatKeyCode(parts[parts.length - 1]);
  const mods = parts.slice(0, -1).map((mod) => {
    if (mod === "Control") return mac ? "⌃" : "Ctrl";
    if (mod === "Alt") return mac ? "⌥" : "Alt";
    if (mod === "Shift") return mac ? "⇧" : "Shift";
    if (mod === "Meta") return mac ? "⌘" : "Win";
    return mod;
  });
  return [...mods, key].join(" + ");
}

/**
 * Captures a valid voice shortcut from a settings key-recorder event.
 * - On `keydown`: captures modifier combinations (`Alt+Space`, `Control+Period`) or single function keys (`F8`).
 * - On `keyup`: captures a single modifier tap (`AltRight`, `ShiftRight`) when no other key was pressed alongside it.
 */
export function shortcutFromKeyEvent(event: KeyEventLike, phase: "keydown" | "keyup", hadOtherKey: boolean): string | undefined {
  if (event.isComposing || event.repeat) return undefined;
  if (phase === "keyup") {
    if (!hadOtherKey && SINGLE_MODIFIERS.has(event.code)) return normalizeVoiceShortcut(event.code);
    return undefined;
  }
  if (MODIFIER_CODES.has(event.code)) return undefined;
  const mods: string[] = [];
  if (event.ctrlKey) mods.push("Control");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Meta");
  const candidate = mods.length ? `${mods.join("+")}+${event.code}` : event.code;
  return normalizeVoiceShortcut(candidate);
}

interface ParsedShortcut {
  raw: string;
  singleModifier: boolean;
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

function parseShortcut(shortcut: string): ParsedShortcut | undefined {
  const normalized = normalizeVoiceShortcut(shortcut);
  if (!normalized || normalized === VOICE_SHORTCUT_OFF) return undefined;
  if (!normalized.includes("+")) {
    return {
      raw: normalized,
      singleModifier: SINGLE_MODIFIERS.has(normalized),
      code: normalized,
      ctrl: normalized === "ControlLeft" || normalized === "ControlRight",
      alt: normalized === "AltLeft" || normalized === "AltRight",
      shift: normalized === "ShiftLeft" || normalized === "ShiftRight",
      meta: normalized === "MetaLeft" || normalized === "MetaRight",
    };
  }
  const parts = normalized.split("+");
  const mods = new Set(parts.slice(0, -1));
  return {
    raw: normalized,
    singleModifier: false,
    code: parts[parts.length - 1],
    ctrl: mods.has("Control"),
    alt: mods.has("Alt"),
    shift: mods.has("Shift"),
    meta: mods.has("Meta"),
  };
}

function matchesKeyDown(parsed: ParsedShortcut, event: KeyEventLike): boolean {
  if (event.code !== parsed.code) return false;
  if (parsed.singleModifier) {
    // Only the chosen modifier may be down (avoid stealing Alt+Ctrl or Alt+Shift combos).
    const otherCtrl = !parsed.ctrl && event.ctrlKey;
    const otherAlt = !parsed.alt && event.altKey;
    const otherShift = !parsed.shift && event.shiftKey;
    const otherMeta = !parsed.meta && event.metaKey;
    return !otherCtrl && !otherAlt && !otherShift && !otherMeta;
  }
  return event.ctrlKey === parsed.ctrl && event.altKey === parsed.alt && event.shiftKey === parsed.shift && event.metaKey === parsed.meta;
}

function matchesKeyUp(parsed: ParsedShortcut, event: KeyEventLike): boolean {
  if (event.code === parsed.code) return true;
  if (parsed.singleModifier) return false;
  if (parsed.ctrl && (event.key === "Control" || event.code === "ControlLeft" || event.code === "ControlRight")) return true;
  if (parsed.alt && (event.key === "Alt" || event.code === "AltLeft" || event.code === "AltRight")) return true;
  if (parsed.shift && (event.key === "Shift" || event.code === "ShiftLeft" || event.code === "ShiftRight")) return true;
  if (parsed.meta && (event.key === "Meta" || event.code === "MetaLeft" || event.code === "MetaRight")) return true;
  return false;
}

export type VoiceHoldState = "idle" | "arming" | "listening" | "locked";

export interface VoiceHoldControllerOptions {
  getShortcut(): string;
  canStart(): boolean;
  /** True while audio capture is still opening (e.g. a browser microphone permission prompt may briefly steal focus). */
  isStarting?: () => boolean;
  thresholdMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear?: (id: ReturnType<typeof setTimeout>) => void;
  onStart(): void;
  onLock(): void;
  onFinish(): void;
  onCancel(): void;
}

export interface KeyActionResult {
  handled: boolean;
  preventDefault: boolean;
}

/**
 * Pure push-to-talk keyboard state machine shared by VoiceSummon and its unit tests:
 * - Requires holding the configured key for `thresholdMs` (default 220ms) before starting capture.
 * - Silently aborts when another key is pressed during arming (so normal modifier combos keep working).
 * - Supports pressing Space while holding to lock hands-free mode, Enter to send when locked, and Escape to cancel.
 * - Cleans up cleanly on window blur and tab visibility changes so keys never stick.
 */
export function createVoiceHoldController(options: VoiceHoldControllerOptions) {
  const thresholdMs = options.thresholdMs ?? VOICE_HOLD_THRESHOLD_MS;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = options.clear ?? ((id) => clearTimeout(id));

  let current: VoiceHoldState = "idle";
  let activeParsed: ParsedShortcut | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearTimer() {
    if (timer !== undefined) {
      clear(timer);
      timer = undefined;
    }
  }

  function reset() {
    clearTimer();
    current = "idle";
    activeParsed = undefined;
  }

  function lock() {
    if (current !== "listening") return;
    current = "locked";
    options.onLock();
  }

  // The header already applied the hold threshold. Share keyboard locking and cancellation with it.
  function onPointerHold() {
    if (current !== "idle" || !options.canStart()) return;
    current = "listening";
    options.onStart();
  }

  function onPointerEnd(cancelled: boolean) {
    if (activeParsed || current !== "listening") return;
    reset();
    if (cancelled) options.onCancel();
    else options.onFinish();
  }

  function onKeyDown(event: KeyEventLike): KeyActionResult {
    if (event.isComposing || event.defaultPrevented) return { handled: false, preventDefault: false };

    if (event.key === "Escape" && current !== "idle") {
      const wasActive = current === "listening" || current === "locked";
      reset();
      if (wasActive) options.onCancel();
      return { handled: true, preventDefault: true };
    }

    if (current === "locked") {
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        reset();
        options.onFinish();
        return { handled: true, preventDefault: true };
      }
      const parsed = activeParsed ?? parseShortcut(options.getShortcut());
      if (parsed && !event.repeat && matchesKeyDown(parsed, event)) {
        reset();
        options.onFinish();
        return { handled: true, preventDefault: true };
      }
      return { handled: false, preventDefault: false };
    }

    if (current === "listening") {
      if (activeParsed && matchesKeyDown(activeParsed, event)) {
        return { handled: true, preventDefault: !activeParsed.singleModifier };
      }
      if (event.code === "Space" && !event.repeat && activeParsed?.code !== "Space") {
        lock();
        return { handled: true, preventDefault: true };
      }
      return { handled: false, preventDefault: false };
    }

    if (current === "arming") {
      if (activeParsed && matchesKeyDown(activeParsed, event)) {
        return { handled: true, preventDefault: !activeParsed.singleModifier };
      }
      // Another key was pressed before the hold threshold: treat as an ordinary shortcut combo and abort silently.
      reset();
      return { handled: false, preventDefault: false };
    }

    // Idle state
    if (event.repeat) return { handled: false, preventDefault: false };
    const parsed = parseShortcut(options.getShortcut());
    if (!parsed || !matchesKeyDown(parsed, event)) return { handled: false, preventDefault: false };
    if (!options.canStart()) return { handled: false, preventDefault: false };

    current = "arming";
    activeParsed = parsed;
    timer = schedule(() => {
      timer = undefined;
      if (current !== "arming") return;
      if (!options.canStart()) {
        reset();
        return;
      }
      current = "listening";
      options.onStart();
    }, thresholdMs);

    // Prevent default immediately on combos (e.g. Option+Space typing NBSP on macOS), but leave bare modifiers untouched until triggered.
    return { handled: true, preventDefault: !parsed.singleModifier };
  }

  function onKeyUp(event: KeyEventLike): KeyActionResult {
    if (!activeParsed || (current !== "arming" && current !== "listening")) {
      return { handled: false, preventDefault: false };
    }
    if (!matchesKeyUp(activeParsed, event)) return { handled: false, preventDefault: false };

    if (current === "arming") {
      reset();
      return { handled: true, preventDefault: false };
    }

    // Releasing the hold ends capture and dispatches directly to the secretary.
    reset();
    options.onFinish();
    return { handled: true, preventDefault: true };
  }

  function onBlur() {
    if (current === "arming") {
      reset();
      return;
    }
    if (current === "listening") {
      // If a browser microphone permission prompt stole focus while opening the mic, stay in hands-free mode.
      if (options.isStarting?.()) {
        lock();
        return;
      }
      // Losing focus is not an explicit release. Discard the unfinished utterance.
      reset();
      options.onCancel();
    }
  }

  function onVisibilityHidden() {
    if (current === "arming") {
      reset();
      return;
    }
    if (current === "listening" || current === "locked") {
      reset();
      options.onCancel();
    }
  }

  return {
    state: () => current,
    onPointerHold,
    onPointerEnd,
    onKeyDown,
    onKeyUp,
    onBlur,
    onVisibilityHidden,
    lock,
    reset,
  };
}
