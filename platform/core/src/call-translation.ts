import { CAPTION_LIMITS, captionSchema, spokenInterpretationSchema, type Caption, type CaptionTranslation, type SpokenInterpretation } from "./call-agent.ts";
import type { Availability, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Live translation and spoken interpretation in a call (MA11; requirements-agent-host, AGH-195 to AGH-197, AGH-303;
 * HAT-68 to HAT-70; docs/design/agent-host.md, section 15).
 *
 * - Each admitted participant chooses their own target language for translated captions independently; changing it
 *   never alters another participant's captions or the meeting's own caption/transcription language fields (AGH-197).
 * - Translated captions carry the translated text alongside the original text so the original stays one step away
 *   (AGH-195). The kept meeting transcript always stores what was said in the original spoken language (AGH-197).
 * - Optional spoken interpretation synthesizes the translation privately for the listeners who turned it on in that
 *   language, marked as machine interpretation, and is never mixed into the call's room audio track (AGH-196).
 * - Without a configured translator, translated captions are not offered and report the reason (AGH-195, HAT-70).
 */

/** Curated BCP 47 target languages offered in the Meet caption translation selector; the API accepts any valid BCP 47 tag. */
export const LIVE_TRANSLATION_LANGUAGES = [
  { tag: "en", label: "English" },
  { tag: "zh-CN", label: "中文（简体）" },
  { tag: "zh-TW", label: "中文（繁體）" },
  { tag: "es", label: "Español" },
  { tag: "fr", label: "Français" },
  { tag: "de", label: "Deutsch" },
  { tag: "ja", label: "日本語" },
  { tag: "ko", label: "한국어" },
  { tag: "pt-BR", label: "Português" },
  { tag: "ar", label: "العربية" },
  { tag: "hi", label: "हिन्दी" },
  { tag: "it", label: "Italiano" },
  { tag: "ru", label: "Русский" },
  { tag: "nl", label: "Nederlands" },
] as const;

/** Bounds and defaults for live translation (AGH-303). */
export const LIVE_TRANSLATION_BOUNDS = {
  /** A translated caption follows its final text within 2 seconds (AGH-303). */
  translationLatencyMs: 2000,
  /** Maximum in-memory synthesized interpretation entries cached per process while calls run. */
  maxAudioCacheEntries: 200,
  /** Maximum total decoded bytes of spoken interpretation audio kept in memory per server process (20 MB). */
  maxAudioCacheBytes: 20 * 1024 * 1024,
  /** Default volume applied to remote speakers' audio while spoken interpretation plays (AGH-196). */
  duckedRemoteVolume: 0.2,
} as const;

/** A participant's own live translation and spoken interpretation preference for one call (AGH-195 to AGH-197). */
export interface CallTranslationPreference {
  /** Target BCP 47 language tag for translated captions, omitted when showing the original spoken language. */
  language?: string;
  /** Whether private spoken interpretation audio is enabled for this participant alone. */
  interpretation: boolean;
  /** When the preference was last updated, in milliseconds since 1970. */
  updatedAt?: number;
}

/** Full per-listener translation status for one call, returned by `meet.translation.get` and `meet.translation.set`. */
export interface CallTranslationState {
  call: string;
  /** The caller's own caption target language (BCP 47), omitted when reading original captions (AGH-197). */
  language?: string;
  /** Whether private spoken interpretation is enabled for the caller alone (AGH-196). */
  interpretation: boolean;
  /** Whether live translated captions are ready for this organization, or why not (AGH-195, HAT-70). */
  translation: Availability;
  /** Whether private spoken interpretation is ready (translator + speech model), or why not (AGH-196). */
  spokenInterpretation: Availability;
  /** The meeting's own caption and transcription languages, kept apart from each reader's language (AGH-197, GLB-050). */
  meetingLanguages?: { caption?: string; transcription?: string };
  /** Always true: the kept transcript always preserves the original spoken language (AGH-197). */
  transcriptPreservesOriginal: true;
}

/** Answer of `meet.translation.captions`: final captions since admission, enriched with `translation` when a target language applies. */
export interface TranslatedCaptionsResult {
  call: string;
  /** Target language applied to this response, omitted when returning original captions. */
  language?: string;
  captions: Caption[];
  /** Position to pass as `after` on the next call. */
  position: number;
  /** Separate meeting-level language fields when the call belongs to a meeting (AGH-197, GLB-050). */
  meetingLanguages?: { caption?: string; transcription?: string };
}

/**
 * Attaches a per-listener translation onto a caption without mutating or overwriting the original `text` or `language`
 * (AGH-195, AGH-197). Returns the caption unchanged when `translation` is omitted.
 */
export function withCaptionTranslation(caption: Caption, translation: CaptionTranslation | undefined): Caption {
  if (!translation) return caption;
  return { ...caption, translation };
}

const availabilitySchema = {
  type: "object",
  required: ["state"],
  additionalProperties: false,
  properties: {
    state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] },
    reason: { type: "string" },
  },
} as const satisfies JsonSchema;

const meetingLanguagesSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    caption: { type: "string", minLength: 2, maxLength: 35, description: "The meeting's own caption language tag (GLB-050)." },
    transcription: { type: "string", minLength: 2, maxLength: 35, description: "The meeting's own transcription language tag (GLB-050)." },
  },
} as const satisfies JsonSchema;

const callField = { type: "string", minLength: 1, maxLength: 64, description: "The running call's id, from meet.session.join, rtc.call.list or an rtc event." } as const;
const languageTag = { type: "string", minLength: 2, maxLength: 35, description: "BCP 47 target language tag, for example zh-CN, es, fr or en." } as const;
const allChannels = { channels: ["http", "mcp", "cli", "automation"], module: "meet", version: 1, execution: "inline" } as const;

const translationStateSchema = {
  type: "object",
  required: ["call", "interpretation", "translation", "spokenInterpretation", "transcriptPreservesOriginal"],
  additionalProperties: false,
  properties: {
    call: callField,
    language: languageTag,
    interpretation: { type: "boolean", description: "True when private spoken interpretation is enabled for the caller alone." },
    translation: availabilitySchema,
    spokenInterpretation: availabilitySchema,
    meetingLanguages: meetingLanguagesSchema,
    transcriptPreservesOriginal: { const: true, description: "Always true: kept meeting transcripts always retain the original spoken language." },
  },
} as const satisfies JsonSchema;

export const callTranslationCapabilities = {
  get: {
    ...allChannels,
    openWorld: false,
    id: "meet.translation.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    description: "Reads your own live caption translation language and spoken interpretation setting in a call you are admitted to, along with whether the organization's translator and speech model are ready (or why not), and the meeting's separate language fields.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: { call: callField },
    },
    output: translationStateSchema,
  },
  set: {
    ...allChannels,
    openWorld: false,
    id: "meet.translation.set",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "participate", resource: "rtc.call", target: "call" }],
    description: "Sets your own live caption target language (or null to return to original spoken captions) and optional private spoken interpretation toggle in a call you are admitted to. Never changes another participant's captions or the kept original-language transcript. Refused with the reason when no translator or speech model is configured.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: {
        call: callField,
        language: {
          type: ["string", "null"],
          minLength: 2,
          maxLength: 35,
          description: "Target BCP 47 language tag (for example zh-CN, fr, es), or null to show captions in their original language.",
        },
        interpretation: {
          type: "boolean",
          description: "True to receive private synthesized spoken interpretation in your target language; false to turn it off.",
        },
      },
    },
    output: translationStateSchema,
  },
  captions: {
    ...allChannels,
    openWorld: true,
    id: "meet.translation.captions",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [
      { act: "read", resource: "rtc.call", target: "call" },
      { act: "translate", resource: "rtc.call", target: "call", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Reads final captions since your admission in a call you are admitted to, translated into your chosen target language (or an explicit language tag) through the organization's translator while keeping every caption's original spoken text alongside the translation. Multiple listeners choosing the same language share one cached translation.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: {
        call: callField,
        language: { ...languageTag, description: "Optional BCP 47 target language tag override; defaults to your saved caption language for this call." },
        after: { type: "integer", minimum: 0, description: "Return captions strictly after this position; omit to start from your admission." },
        limit: { type: "integer", minimum: 1, maximum: CAPTION_LIMITS.page, description: "Maximum number of captions to return, 50 when omitted." },
      },
    },
    output: {
      type: "object",
      required: ["call", "captions", "position"],
      additionalProperties: false,
      properties: {
        call: callField,
        language: languageTag,
        captions: { type: "array", items: captionSchema },
        position: { type: "integer", minimum: 0 },
        meetingLanguages: meetingLanguagesSchema,
      },
    },
  },
  interpret: {
    ...allChannels,
    openWorld: true,
    id: "meet.translation.interpret",
    kind: "command",
    effect: "external",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [
      { act: "read", resource: "rtc.call", target: "call" },
      { act: "translate", resource: "rtc.call", target: "call", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Synthesizes private spoken interpretation audio for one final caption in a call you are admitted to, using the organization's translator and speech model. Returned only to the requesting listener, marked as machine interpretation, never mixed into the call's room audio track and never stored.",
    input: {
      type: "object",
      required: ["call", "caption"],
      additionalProperties: false,
      properties: {
        call: callField,
        caption: { type: "string", minLength: 1, maxLength: 64, description: "The final caption id from meet.translation.captions or live signaling." },
        language: { ...languageTag, description: "Optional BCP 47 target language tag override; defaults to your saved caption language for this call." },
        voice: { type: "string", minLength: 1, maxLength: 100, description: "Optional voice name offered by the organization's speech model." },
      },
    },
    output: spokenInterpretationSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

/** Events refer only to preference changes and never carry caption words or audio (AGH-046, HAT-32). */
export const callTranslationEvents: EventDefinition[] = [
  {
    type: "meet.translation.changed",
    version: 1,
    description: "A participant changed their own live caption target language or private spoken interpretation setting in a call.",
    resource: "rtc.call",
    audience: "actor",
    flowSubjectRead: true,
    data: {
      type: "object",
      required: ["call", "participant", "interpretation"],
      properties: {
        call: { type: "string", description: "The call's id; read it with rtc.call.get." },
        participant: { type: "string", description: "The participant whose own translation preference changed." },
        language: { type: ["string", "null"], description: "The chosen BCP 47 target language tag, or null when returned to the original spoken language." },
        interpretation: { type: "boolean", description: "Whether private spoken interpretation is enabled for this participant." },
      },
    },
  },
];

export type { CaptionTranslation, SpokenInterpretation };
