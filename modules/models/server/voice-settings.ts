import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { OGG_OPUS_MAX_DURATION_MS } from "@open-workspace/core/ogg-opus";
import { DEFAULT_VOICE_SHORTCUT, normalizeVoiceShortcut, voiceEngines, type VoiceEnding, type VoiceEngine } from "@open-workspace/core/voice";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { MODEL_USE_ID } from "@open-workspace/server-core/models";
import type { ModelPolicy } from "./policy.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * The settings of voice input (docs/design/voice-input.md, section 2; VOI-040), through the configuration service
 * like every setting: the deployment's value from its environment, an organization's in Admin, a person's where the
 * setting lets them, each shown with where it comes from and changed against the version it was read at. Whether
 * voice input is on for a module is the switch of that module's use (Admin › Apps › AI models › Uses).
 *
 * The numbers are published defaults a deployment changes: 120 seconds is the longest a spoken prompt usually is in
 * Gemini's composer before it is cut, 10 minutes the longest voice message Google Chat sends (requirements-voice-
 * input.md, VOI-008), and 2 seconds of silence what counts as the end when a person turns that on (VOI-004).
 */

export const voiceKeys = {
  engines: "models.voice.engines", engine: "models.voice.engine", ending: "models.voice.ending", silence: "models.voice.silence",
  maxSeconds: "models.voice.maxSeconds", messageMaxSeconds: "models.voice.messageMaxSeconds", language: "models.voice.language",
  shortcut: "models.voice.shortcut",
  companyOnly: "models.voice.companyOnly", monthlySeconds: "models.voice.monthlySeconds",
  onDevice: "models.voice.onDevice", vendorService: "models.voice.vendorService", tidy: "models.voice.tidy",
  speechVoice: "models.speech.voice", speechMaxCharacters: "models.speech.maxCharacters", liveMaxSeconds: "models.live.maxSeconds",
} as const;
/**
 * The longest live utterance of a call the models module takes, by default and at most: the 30 minutes a recorded
 * track's window has, which is also the ceiling readOggOpus keeps whatever its caller asks.
 */
export const LIVE_MAX_SECONDS = OGG_OPUS_MAX_DURATION_MS / 1000;

/** One request of OpenAI's speech API takes at most 4096 characters (VOI-022). */
export const MAX_SPEECH_CHARACTERS = 4096;

const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export const voiceSettings: ServerConfigDefinition[] = [{
  key: voiceKeys.engines, version: 1, type: "list", label: "Voice input: engines allowed",
  description: "Where speech may become text: server (a speech model the workspace calls), device (a recognizer on the person's device; no audio leaves it), vendor (the browser's or phone's own service, which sends audio to its maker). The deployment's limit, which an organization may shorten; the device and the vendor's service each have a switch of their own beside it.",
  default: ["server", "device"], scopes: ["organization"], narrows: true, effect: "live", minimumItems: 0,
  normalize(value: ConfigValue) {
    const wrong = (value as string[]).find((entry) => !(voiceEngines as readonly string[]).includes(entry));
    if (wrong) throw new WorkspaceError("invalid_input", `${voiceKeys.engines} lists server, device or vendor, not "${wrong}".`);
    return voiceEngines.filter((engine) => (value as string[]).includes(engine));
  },
}, {
  // The two switches an organization's administrator flips (VOI-007, V4). `models.voice.engines` above stays the
  // limit: what the deployment offers at all, which an organization may only shorten. An engine on the device is
  // offered where both say so. The first only narrows, so a deployment that turns it off turns it off for everyone.
  key: voiceKeys.onDevice, version: 1, type: "boolean", label: "Voice input: recognition on the device",
  description: "Allows a recognizer that runs on the person's own device: the browser's on-device recognizer, the phone's own. No audio and no text leaves the device, so it is the only engine an end-to-end encrypted conversation may use; the server records only that a session ran. Off, an encrypted conversation has no voice input.",
  default: true, scopes: ["organization"], narrows: true, effect: "live",
}, {
  // Not a limit: its default is off, and a limit could then never be turned on below the deployment. The
  // deployment's part is whether `models.voice.engines` lists `vendor` at all, which it does not unless set.
  key: voiceKeys.vendorService, version: 1, type: "boolean", label: "Voice input: the browser's or phone's vendor service",
  description: "Allows the speech service of the browser's or the phone's maker, which sends the audio to that company: a service your organization has not configured, in a region nobody chose. Off unless turned on here, and offered only where the deployment lists vendor among its engines (models.voice.engines). Never used for an end-to-end encrypted conversation, nor where speech is kept in the company.",
  default: false, scopes: ["organization"], effect: "live",
}, {
  key: voiceKeys.engine, version: 1, type: "enum", options: [...voiceEngines], label: "Voice input: preferred engine",
  description: "The engine tried first among those allowed. An organization locks it to keep people from choosing their own.",
  default: "server", scopes: ["organization", "user"], effect: "live",
}, {
  key: voiceKeys.ending, version: 1, type: "enum", options: ["send", "review"], label: "Voice input: finishing",
  description: "What finishing does: send sends what was said at once; review leaves it in the composer to edit.",
  default: "send", scopes: ["organization", "user"], effect: "live",
}, {
  key: voiceKeys.silence, version: 1, type: "integer", minimum: 0, maximum: 10, label: "Voice input: send when I stop speaking",
  description: "The seconds of silence that end voice input and send what was said; 0 never ends on a pause. Google's Gemini stopped ending on a pause in 2026, so it is off unless turned on, and 2 seconds is the usual choice.",
  default: 0, scopes: ["organization", "user"], effect: "live",
}, {
  key: voiceKeys.maxSeconds, version: 1, type: "integer", minimum: 5, maximum: 600, label: "Voice input: longest utterance",
  description: "The longest a person may speak into a composer at once, in seconds. Reached, what was said stays in the composer to review.",
  default: 120, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: voiceKeys.messageMaxSeconds, version: 1, type: "integer", minimum: 5, maximum: 3600, label: "Voice messages: longest recording",
  description: "The longest voice message, in seconds. Google Chat's limit is 10 minutes.",
  default: 600, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: voiceKeys.liveMaxSeconds, version: 1, type: "integer", minimum: 1, maximum: LIVE_MAX_SECONDS, label: "Live speech: longest utterance",
  description: "The longest one utterance heard in a call may be when it is sent to a speech model whole, in seconds. A longer one is refused before it is read to its end. 30 minutes is the longest window of a recorded track.",
  default: LIVE_MAX_SECONDS, scopes: [], effect: "live",
}, {
  key: voiceKeys.language, version: 1, type: "string", label: "Voice input: language",
  description: "The language a person speaks into composers, as a tag such as en-US or zh-CN. Without it, their interface language.",
  scopes: ["user"], effect: "live",
  normalize(value: ConfigValue) {
    if (!LANGUAGE.test(value as string)) throw new WorkspaceError("invalid_input", `${voiceKeys.language} is a language tag such as en-US or zh-CN.`);
    return value;
  },
}, {
  key: voiceKeys.shortcut, version: 1, type: "string", label: "Voice input: push-to-talk shortcut",
  description: "The keyboard key or combination a person holds to speak directly to their workspace secretary (for example AltRight, ShiftRight, Alt+Space, or off).",
  default: DEFAULT_VOICE_SHORTCUT, scopes: ["user"], effect: "live",
  normalize(value: ConfigValue) {
    const normalized = typeof value === "string" ? normalizeVoiceShortcut(value) : undefined;
    if (!normalized) throw new WorkspaceError("invalid_input", `${voiceKeys.shortcut} must be a supported modifier key (such as AltRight or ShiftRight), a modifier combination (such as Alt+Space), or off.`);
    return normalized;
  },
}, {
  key: voiceKeys.companyOnly, version: 1, type: "boolean", label: "Voice input: keep speech in the company",
  description: "Speech goes only to connections marked private, which run on the company's own machines, or stays on the device. A cloud speech model is never called, and the vendor's service is not offered.",
  default: false, scopes: ["organization"], effect: "live",
}, {
  key: voiceKeys.monthlySeconds, version: 1, type: "integer", minimum: 0, label: "Voice input: monthly budget in seconds",
  description: "The seconds of audio the organization may have turned into text by speech models in a calendar month (UTC); 0 sets no limit. Used up, voice input is refused with the reason until the month ends; recognition on the device does not count.",
  default: 0, scopes: ["organization"], effect: "live",
}, {
  // Tidying (V5, VOI-013). Off until an administrator names a use: configuring a fast model turns nothing on by
  // itself (decision 0054), and the use `models.voiceTidy` has its own switch besides, in Admin › Apps › AI models.
  key: voiceKeys.tidy, version: 1, type: "list", label: "Voice input: tidy what was said",
  description: "The voice uses whose transcripts a fast text model tidies before they are sent, by their ids, such as copilot.voice: filler words and false starts removed, punctuation fixed, no word added and the meaning kept. The model is sent the words said and nothing else. The person sees the result as a proposal and can go back to what they said. Empty unless set, so tidying is off.",
  default: [], scopes: ["organization"], effect: "live",
  normalize(value: ConfigValue) {
    const wrong = (value as string[]).find((entry) => !MODEL_USE_ID.test(entry));
    if (wrong) throw new WorkspaceError("invalid_input", `${voiceKeys.tidy} lists uses by their ids, such as copilot.voice, not "${wrong}".`);
    return value;
  },
}, {
  // Reading aloud (V5, VOI-022). Which engines may read is not set here: it is the choice made above for listening,
  // the deployment's list and the organization's two switches, so that one decision covers the device both ways.
  key: voiceKeys.speechVoice, version: 1, type: "string", label: "Reading aloud: the speech model's voice",
  description: "The provider's voice for reading aloud. When unset, Gemini speech models use Zephyr and other speech models use alloy. The device chooses its own voice.",
  scopes: ["organization"], effect: "live",
  normalize(value: ConfigValue) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:-]{0,63}$/u.test(value as string)) throw new WorkspaceError("invalid_input", `${voiceKeys.speechVoice} is the name of a voice, at most 64 letters, digits, spaces, dots, dashes, colons or underscores.`);
    return value;
  },
}, {
  key: voiceKeys.speechMaxCharacters, version: 1, type: "integer", minimum: 200, maximum: MAX_SPEECH_CHARACTERS, label: "Reading aloud: longest text",
  description: "The most characters of a text read aloud at once, by a speech model or by the device's voice. A longer text is read up to the end of a sentence near that length. 4096 is the most one request of OpenAI's speech API takes.",
  default: MAX_SPEECH_CHARACTERS, scopes: ["organization"], narrows: true, effect: "live",
}];

/** What an organization set for reading aloud: the speech model's voice and the most characters read at once. */
export async function readingChoices(configuration: ConfigurationService, context: Pick<ExecutionContext, "workspace">): Promise<{ voice?: string; maxCharacters: number }> {
  const at = placesOf(context.workspace);
  const [voice, maxCharacters] = await Promise.all([configuration.value<string>(voiceKeys.speechVoice, at), configuration.value<number>(voiceKeys.speechMaxCharacters, at)]);
  return { voice, maxCharacters: maxCharacters ?? MAX_SPEECH_CHARACTERS };
}

/** What applies to one person's voice input now, from the settings of their organization and their own. */
export interface VoiceChoices {
  /** The engines the organization allows, in the order they are tried. */
  engines: VoiceEngine[];
  ending: VoiceEnding;
  silenceSeconds: number;
  maxSeconds: number;
  language?: string;
  shortcut: string;
  companyOnly: boolean;
  /** The voice uses whose transcripts are tidied before they are sent. */
  tidy: string[];
  may: { ending: boolean; silence: boolean };
}

export async function voiceChoices(configuration: ConfigurationService, context: Pick<ExecutionContext, "workspace" | "actor">, purpose: "input" | "message" = "input"): Promise<VoiceChoices> {
  const at = placesOf(context.workspace, context.actor.id);
  const reader = await configuration.snapshot(at);
  const read = async <T extends ConfigValue>(key: string) => (await reader.resolve(key, at)) as { value?: T; locked?: object };
  const [allowed, preferred, ending, silence, max, language, shortcut, companyOnly, onDevice, vendorService, tidy] = await Promise.all([
    read<string[]>(voiceKeys.engines), read<VoiceEngine>(voiceKeys.engine), read<VoiceEnding>(voiceKeys.ending), read<number>(voiceKeys.silence),
    read<number>(purpose === "message" ? voiceKeys.messageMaxSeconds : voiceKeys.maxSeconds), read<string>(voiceKeys.language), read<string>(voiceKeys.shortcut), read<boolean>(voiceKeys.companyOnly),
    read<boolean>(voiceKeys.onDevice), read<boolean>(voiceKeys.vendorService), read<string[]>(voiceKeys.tidy),
  ]);
  // What the deployment offers and the organization kept, then the organization's two switches: the device unless
  // turned off, the vendor's service only when turned on.
  const switched: Record<VoiceEngine, boolean> = { server: true, device: onDevice.value !== false, vendor: vendorService.value === true };
  const engines = voiceEngines.filter((engine) => (allowed.value ?? []).includes(engine) && switched[engine]);
  const first = preferred.value ?? "server";
  return {
    engines: [...engines.filter((engine) => engine === first), ...engines.filter((engine) => engine !== first)],
    ending: ending.value ?? "send", silenceSeconds: silence.value ?? 0, maxSeconds: max.value ?? 120,
    ...(language.value ? { language: language.value } : {}), shortcut: shortcut.value ?? DEFAULT_VOICE_SHORTCUT,
    companyOnly: companyOnly.value ?? false, tidy: tidy.value ?? [],
    may: { ending: !ending.locked, silence: !silence.locked },
  };
}

/** The first moment of the calendar month a time is in, in UTC: budgets run by the month. */
export const monthOf = (at: number) => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1); };

/**
 * The policy voice input brings (policy.ts): for speech alone, the organization's choice to keep it in the company,
 * and its month's budget in seconds. Keeping speech in the company holds both ways: what is said does not go to a
 * cloud model to be written down, and what is read aloud does not go to one to be spoken (V5). The budget counts
 * seconds heard, so reading aloud is not held to it. Other kinds of use are held to neither; A2 brings theirs.
 */
export function voicePolicy(configuration: ConfigurationService, repository: ModelsRepository, now: () => number = Date.now): ModelPolicy {
  return {
    async refuses({ connection }, use, context) {
      if ((use.kind !== "transcription" && use.kind !== "speech") || connection.private) return undefined;
      if (!await configuration.value<boolean>(voiceKeys.companyOnly, placesOf(context.workspace))) return undefined;
      return `your organization keeps speech in the company, and ${connection.name} is not one of its own servers. An administrator connects a private speech model in Admin › Apps › AI models, or allows ${use.kind === "speech" ? "the device's own voice" : "recognition on the device"}.`;
    },
    async spent(use, context) {
      if (use.kind !== "transcription") return undefined;
      const limit = await configuration.value<number>(voiceKeys.monthlySeconds, placesOf(context.workspace)) ?? 0;
      if (!limit) return undefined;
      const used = await repository.audioSeconds(context.workspace, monthOf(now()));
      if (used < limit) return undefined;
      return `your organization's speech budget for this month is used up (${Math.round(used)} of ${limit} seconds). Typing still works; an administrator can raise the budget in Admin.`;
    },
  };
}
