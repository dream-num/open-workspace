import type { PassageEvidence } from "@open-workspace/core/call-artifacts";
import type { Availability, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { DataKind } from "./data-policy.ts";
import { token } from "./module.ts";

/*
 * The models (decision 0018; docs/design/models.md). One module, `models`, calls every model; the others say in
 * their manifests where they use one, each place a use with an id of their own, so that Admin › Apps › AI models
 * lists them without a central list (ADM-02) and an administrator chooses which model serves which use.
 */

/**
 * What a use asks of a model. `chat` is a capable model that holds a conversation; `fast` a cheaper, quicker one for
 * short completions; `vision` one that reads images; `embedding` turns text into vectors; `speech` reads text aloud;
 * `transcription` turns speech into text; `image` draws a picture from a description. Each kind has a default model,
 * which Admin proposes when a feature is turned on (decision 0054); a default makes no use work by itself.
 */
export const modelKinds = ["chat", "fast", "vision", "embedding", "speech", "transcription", "translation", "image"] as const;
export type ModelKind = (typeof modelKinds)[number];

/** The eight administrator-facing model roles in display order (Part R, R.2). */
export const modelRoleOrder = ["chat", "fast", "vision", "embedding", "transcription", "speech", "image", "translation"] as const satisfies readonly ModelKind[];

/** Reasoning effort levels supported for reasoning-capable models. */
export const reasoningEfforts = ["off", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (reasoningEfforts as readonly string[]).includes(value);
}

/** Three simplified administrator-facing intelligence tiers mapped onto BP61's eight model roles. */
export const modelTierOrder = ["high", "medium", "low"] as const;
export type ModelTierId = (typeof modelTierOrder)[number];

export interface ModelTierMetadata {
  tier: ModelTierId;
  name: string;
  zhCN: string;
  description: string;
  /** BP61 model roles grouped under this tier. */
  roles: readonly ModelKind[];
  /** Recommended default reasoning effort when the bound model supports reasoning. */
  defaultReasoningEffort: ReasoningEffort;
}

/** High / Medium / Low tier groupings over BP61's eight named roles without changing `modelKinds` or `modelRoleOrder`. */
export const MODEL_TIERS: Readonly<Record<ModelTierId, ModelTierMetadata>> = {
  high: {
    tier: "high",
    name: "High intelligence",
    zhCN: "高智能档",
    description: "Primary reasoning and complex tasks: Copilot conversations, autonomous work, writing, minutes, and deep analysis.",
    roles: ["chat"],
    defaultReasoningEffort: "medium",
  },
  medium: {
    tier: "medium",
    name: "Balanced & multimodal",
    zhCN: "均衡与多模态档",
    description: "Multimodal understanding, translation, image generation, and spoken audio.",
    roles: ["vision", "translation", "image", "speech"],
    defaultReasoningEffort: "low",
  },
  low: {
    tier: "low",
    name: "Fast & low-cost",
    zhCN: "快速低成本档",
    description: "Low-latency triage, short completions, live speech transcription, and vector embeddings.",
    roles: ["fast", "transcription", "embedding"],
    defaultReasoningEffort: "off",
  },
};

/** Returns the tier metadata grouping a BP61 model role. */
export function modelTierOfRole(role: ModelKind): ModelTierMetadata {
  if (role === "chat") return MODEL_TIERS.high;
  if (role === "fast" || role === "transcription" || role === "embedding") return MODEL_TIERS.low;
  return MODEL_TIERS.medium;
}

/** Display metadata for one named model role (Part R, R.2). */
export interface ModelRoleMetadata {
  role: ModelKind;
  name: string;
  zhCN: string;
  description: string;
  /** Simplified tier grouping (High / Medium / Low) over BP61's eight roles. */
  tier?: ModelTierId;
  /** Default reasoning effort proposed when a reasoning-capable model is bound to this role. */
  defaultReasoningEffort?: ReasoningEffort;
}

/** Named metadata for the eight model roles (Part R, R.2). */
export const MODEL_ROLE_META: Readonly<Record<ModelKind, ModelRoleMetadata>> = {
  chat: {
    role: "chat",
    name: "Main model",
    zhCN: "主模型",
    description: "The secretary's model: Copilot conversations, autonomous work, writing help, minutes, flows, and knowledge answers.",
    tier: "high",
    defaultReasoningEffort: "medium",
  },
  fast: {
    role: "fast",
    name: "Fast model",
    zhCN: "快速模型",
    description: "Quick, lower-cost model for triage, turn decisions in calls, and tidying speech.",
    tier: "low",
    defaultReasoningEffort: "off",
  },
  vision: {
    role: "vision",
    name: "Images in",
    zhCN: "图像理解",
    description: "Reads images when the main model cannot. Hidden when the main model already reads images.",
    tier: "medium",
    defaultReasoningEffort: "low",
  },
  embedding: {
    role: "embedding",
    name: "Embeddings",
    zhCN: "向量嵌入",
    description: "Turns text into vectors for knowledge search.",
    tier: "low",
    defaultReasoningEffort: "off",
  },
  transcription: {
    role: "transcription",
    name: "Voice input",
    zhCN: "语音输入",
    description: "Dictation, voice messages, meeting transcripts, and live captions.",
    tier: "low",
    defaultReasoningEffort: "off",
  },
  speech: {
    role: "speech",
    name: "Reading aloud",
    zhCN: "语音朗读",
    description: "Answers read aloud, spoken summaries, meeting agent voice, and interpretation.",
    tier: "medium",
    defaultReasoningEffort: "off",
  },
  image: {
    role: "image",
    name: "Images out",
    zhCN: "图像生成",
    description: "Generates images and illustrations.",
    tier: "medium",
    defaultReasoningEffort: "off",
  },
  translation: {
    role: "translation",
    name: "Translation",
    zhCN: "翻译",
    description: "Chat and document translation.",
    tier: "medium",
    defaultReasoningEffort: "low",
  },
};

/** What a use needs beyond its kind; Admin offers it only the models that can. */
export const modelNeeds = ["tools", "structured-output", "images-in", "live-voice", "live-interpretation"] as const;
export type ModelNeed = (typeof modelNeeds)[number];

/**
 * Per-person usage allowances Google publishes for Business Plus AI features (BP19, GEN-013), enforced by the models
 * module against its own usage records. A caller names the allowance a request counts against; `draw` defaults to
 * `imageGeneration`.
 */
export const modelAllowances = ["docStyleImitation", "imageGeneration", "presentationGeneration", "sheetGeneration", "sheetCanvas", "pdfSpokenSummary", "driveOrganize"] as const;
export type ModelAllowance = (typeof modelAllowances)[number];

/** One place in one module that needs a model, declared in the module's manifest. */
export interface ModelUseDeclaration {
  /** `<module>.<name>`, such as `minutes.summary`: the module's id comes first. */
  id: string;
  kind: ModelKind;
  needs?: ModelNeed[];
  /** A few words for Admin, and a sentence saying what the model is asked to do. English; translations are the page's. */
  label: string;
  description: string;
  /**
   * Whether someone usually waits for the answer on a page (`interactive`, the default) or the work runs in the
   * background (`batch`). Interactive calls go first on a connection's queue.
   */
  priority?: "interactive" | "batch";
  /** The module’s organization boolean setting which restricts this use to connections marked private. */
  privateConnectionSetting?: string;
  /** A use with its own primary may recover with the organization's confirmed role models after its explicit fallbacks. */
  roleFallback?: boolean;
  /**
   * The kinds of data a call of this use sends to its model (data-policy.ts): what an organization's policy keeps on
   * connections marked private (A2). A use that says nothing is held to every kind a policy names.
   */
  sends?: DataKind[];
  /**
   * A person may choose their own model for this use, among those their organization allows, where it lets people
   * choose (COP-07, A2): Copilot's conversations and writing help. Without it the organization's choice holds.
   */
  personal?: boolean;
}

/** The form of a use's id. */
export const MODEL_USE_ID = /^[a-z][a-z0-9]*\.[a-z][A-Za-z0-9_]*$/;

/*
 * AI features (decision 0054; docs/design/models.md, section 2). A feature is what an administrator decides about:
 * one or more uses of a module that make one thing people know, such as Copilot or translation in Chat. It is off
 * for an organization until an administrator turns it on and confirms the model of each of its uses; a kind's
 * default is only proposed. A module groups every use it declares into exactly one of its features.
 */

/** When a feature calls its models: when a person or a program `asked`, or by `itself`, on events or a schedule. */
export const modelRuns = ["asked", "itself"] as const;
export type ModelRun = (typeof modelRuns)[number];

/*
 * Whose model costs a call is (AGP-073). An inside agent's feature says which of its lines its calls are metered in:
 * a person's `conversation`s with their agent, or the agent working `onItsOwn`. The models module meters every call
 * by it, by the inside agent the call's actor names, or as a workspace service (modules/models).
 */
export const agentMeters = ["conversation", "onItsOwn", "meetingHost", "spaceAgent"] as const;
export type AgentMeter = (typeof agentMeters)[number];

/** Localized name and description of an AI feature, in one language. */
export interface FeatureTranslation {
  /** Optional wording for this feature in context. Only name and description appear in the Admin catalog. */
  off?: string;
  noModel?: string;
  name?: string;
  description?: string;
}

/** One AI feature of a module, declared in its manifest beside its uses. */
export interface ModelFeatureDeclaration {
  /** `<module>.<name>`, such as `translation.chat`: the module's id comes first. */
  id: string;
  /** A few words and a sentence on what it does, for Admin. English; translations come from the module's own catalog. */
  name: string;
  description: string;
  /** Localized name and description, by language tag (e.g. "zh-CN"). */
  translations?: Record<string, FeatureTranslation>;
  /**
   * The ids of its uses, each a use the same module declares; a use belongs to exactly one feature. What the feature
   * sends is what its uses send (`sends` on each use, data-policy.ts), so each of them says it.
   */
  uses: string[];
  runs: ModelRun;
  /**
   * Whether the quick set-up proposes it ticked (decision 0054, point 4). A feature that runs by itself is never
   * proposed ticked. Nothing is on because of it: the administrator confirms.
   */
  proposed?: boolean;
  /** Other AI features the administrator must include (or already have enabled) for this shortcut. */
  setupRequires?: string[];
  /** The inside agent's line its calls are metered in, for a feature of an inside agent; any other feature leaves it out. */
  meter?: AgentMeter;
}

/** Attaches per-language AI feature translation catalogs owned by a module to its feature declarations. */
export function translateFeatures<T extends ModelFeatureDeclaration>(
  features: readonly T[],
  catalogs: Readonly<Record<string, Readonly<Record<string, FeatureTranslation>>>>,
): T[] {
  return features.map((feature) => {
    const merged: Record<string, FeatureTranslation> = { ...feature.translations };
    for (const [locale, catalog] of Object.entries(catalogs)) {
      const entry = catalog[feature.id];
      if (entry) merged[locale] = { ...merged[locale], ...entry };
    }
    return Object.keys(merged).length ? { ...feature, translations: merged } : feature;
  });
}

/*
 * The port every module calls a model through (design/models.md, section 4). What a module sees names no provider,
 * holds no key and carries no type of the SDK the models module uses inside: the module asks by use, and the models
 * module resolves the use to a model for the caller's organization, waits its turn on the connection's queue, calls
 * it, tries the use's fallbacks when it fails, and records the usage. Prompts and answers are not kept.
 */

/** A part of a message: text, an image, a call of a tool the caller offered, or what that call gave back. */
export type MessagePart =
  | { type: "text"; text: string }
  /** An image, as base64, with its media type (`image/png`). For a use whose model reads images. */
  | { type: "image"; data: string; mediaType: string }
  | { type: "tool-call"; id: string; name: string; input: unknown }
  /** What the caller's tool gave back for a call, as JSON; `error` when it failed. */
  | { type: "tool-result"; id: string; name: string; output: unknown; error?: boolean };

/** A message of a conversation, in order. System messages say how to answer; tool messages carry tool results. */
export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string | MessagePart[] }
  | { role: "assistant"; content: string | MessagePart[] }
  | { role: "tool"; content: MessagePart[] };

/** A tool the caller offers the model. The model answers with calls of it; the caller runs them, as itself. */
export interface ToolDefinition {
  name: string;
  description: string;
  /** The JSON Schema of the tool's input, an object. */
  input: JsonSchema;
}

export interface GenerateInput {
  /** Recheck the protected source after waiting for each selected provider, including fallbacks. */
  authorize?(): Promise<void>;
  /** The use, as its module declared it: `minutes.summary`. */
  use: string;
  messages: Message[];
  tools?: ToolDefinition[];
  /** Asks for a JSON value of this schema instead of text; the answer is checked against it. */
  output?: JsonSchema;
  /** Default: the use's. Someone waiting goes before background work. */
  priority?: "interactive" | "batch";
  maxOutputTokens?: number;
  temperature?: number;
  /** Optional reasoning effort override for reasoning-capable models; defaults to the resolved role/use setting. */
  reasoningEffort?: ReasoningEffort;
  /** Streams the answer: each piece of text as it arrives. Once a piece has arrived the call does not fall back to
   * another model; a failure after it ends the call.
   */
  onText?(delta: string): void;
  /** Stops the call, waiting or running. */
  signal?: AbortSignal;
  /** Optional per-person allowance this call counts against (GEN-013). */
  allowance?: ModelAllowance;
  /** Optional AI task card id for specialist override & constraints (BP59 Part M.7). */
  taskId?: string;
  /** Optional business process id or slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional workflow or process step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit model chosen on a flow step — highest precedence in the 4-layer binding stack (BP59 Part M.7). */
  flowStepModel?: ModelReference;
}

export interface ToolCall { id: string; name: string; input: unknown }
export interface ModelUsage { inputTokens?: number; outputTokens?: number }

export interface GenerateResult {
  text: string;
  /** The value asked for with `output`, checked against its schema. */
  output?: unknown;
  toolCalls: ToolCall[];
  finish: "stop" | "length" | "tool-calls" | "content-filter" | "other";
  usage: ModelUsage;
  /** The actual connection, model, and provider preset that produced this answer (BP54). */
  source?: { connection: string; model: string; provider: string };
  /**
   * What the caller should tell the person beside the answer, in their words (A2): the organization's budget nearly
   * or fully used, or their own choice of model no longer allowed and the organization's answering instead.
   */
  notices?: string[];
}

export interface EmbedInput {
  use: string;
  values: string[];
  /** Return the actual connection and model for a persisted vector index. */
  includeSource?: true;
  /** Confirm that the source still permits this release after waiting for a provider slot. */
  authorize?: () => Promise<void>;
  priority?: "interactive" | "batch";
  signal?: AbortSignal;
  /** Optional per-person allowance this call counts against (GEN-013). */
  allowance?: ModelAllowance;
  /** Optional AI task card id for specialist override & constraints (BP59 Part M.7). */
  taskId?: string;
  /** Optional business process id or slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional workflow or process step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit model chosen on a flow step — highest precedence in the 4-layer binding stack (BP59 Part M.7). */
  flowStepModel?: ModelReference;
}
export interface Embeddings {
  embeddings: number[][];
  usage: ModelUsage;
  /** The space actually used, including when an allowed fallback served the request. */
  source?: { connection: string; model: string };
  /** As a generated answer's: what to tell the person beside it. */
  notices?: string[];
}

/** Audio in memory: a recording with its media type, such as `audio/wav`, or `audio/L16` for 16-bit PCM. */
export interface AudioBytes { bytes: Uint8Array; mediaType: string }
/** One immutable recorder output. The recorder, after probing its encoded bytes, reports the playable duration. */
export interface RecordedAudio extends AudioBytes {
  mediaType: "audio/ogg" | "audio/flac";
  durationMs: number;
  /** Recheck the source and its task grant before each release to a provider, after obtaining the connection slot. */
  authorize(): Promise<void>;
}
/**
 * One in-memory utterance heard in a call (MA2). Original Opus in Ogg or 16 kHz mono PCM for
 * native voice. Duration is checked against the audio before release at interactive priority.
 */
export interface LiveAudio extends AudioBytes {
  mediaType: "audio/ogg" | "audio/L16";
  live: true;
  durationMs: number;
  /** Recheck that the call is still heard, immediately before the release to a provider. */
  authorize(): Promise<void>;
}
/** Audio as it streams: 16-bit little-endian PCM, with its rate (16 000 Hz unless said) and channels (one). */
export interface AudioFormat { mediaType: string; sampleRate?: number; channels?: number }
export interface TranscriptResult {
  text: string;
  language?: string;
  /** Provider anchors in seconds relative to the start of this audio object. */
  segments?: { start: number; end: number; text: string; language?: string; speaker?: number; evidence?: PassageEvidence }[];
  /** The seconds of audio heard, which is how speech is counted as usage. */
  seconds?: number;
}
export interface TranscribeInput {
  use: string;
  /** A recording kept as a resource, or audio in memory, as voice input has it (design/voice-input.md, section 4). */
  audio: ResourceRef | AudioBytes | RecordedAudio | LiveAudio;
  language?: string;
  /** Names and terms likely to be said, for engines that take them. */
  hints?: string[];
  priority?: "interactive" | "batch";
  signal?: AbortSignal;
  /** Optional per-person allowance this call counts against (GEN-013). */
  allowance?: ModelAllowance;
  /** Optional AI task card id for specialist override & constraints (BP59 Part M.7). */
  taskId?: string;
  /** Optional business process id or slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional workflow or process step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit model chosen on a flow step — highest precedence in the 4-layer binding stack (BP59 Part M.7). */
  flowStepModel?: ModelReference;
}
export interface StreamTranscribeInput {
  use: string;
  format: AudioFormat;
  audio: AsyncIterable<Uint8Array>;
  language?: string;
  hints?: string[];
  signal: AbortSignal;
}
/**
 * Text as it is recognized: pieces that may still change, then final ones; `done` once the audio has ended. A piece
 * belongs to a `segment`, and a later piece of the same segment replaces the earlier one; `start` and `end` are in
 * milliseconds where the engine gives them. With an engine that only answers at the end (`partials` false) the
 * pieces all come after the audio has ended.
 */
export interface TranscriptStream {
  text: AsyncIterable<{ text: string; final: boolean; segment?: number; start?: number; end?: number }>;
  done: Promise<TranscriptResult>;
  partials?: boolean;
}
export interface SpeakInput {
  /** Authorized mono 16 kHz microphone turn for a dedicated speech translation use only. */
  liveInterpretation?: Uint8Array;
  /** Recheck permission to send this text after waiting for a provider. */
  authorize?(): Promise<void>;
  /** A use of the kind `speech`, such as `copilot.speech`. */
  use: string;
  /** What to read aloud, as plain text: what the caller's permissions already let the person read. */
  text: string;
  /** The language of the text, as a tag such as en-US, for engines that take it. */
  language?: string;
  /** A voice of the engine by its name; without it, the organization's. */
  voice?: string;
  priority?: "interactive" | "batch";
  signal?: AbortSignal;
  /** Optional per-person allowance this call counts against (GEN-013). */
  allowance?: ModelAllowance;
  /** Optional AI task card id for specialist override & constraints (BP59 Part M.7). */
  taskId?: string;
  /** Optional business process id or slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional workflow or process step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit model chosen on a flow step — highest precedence in the 4-layer binding stack (BP59 Part M.7). */
  flowStepModel?: ModelReference;
}
/**
 * Speech as an engine made it: the audio in memory with its media type, kept nowhere. An organization limits how
 * much is read at once; `characters` says how much of the text was, and `complete` whether that was all of it.
 */
export interface SpokenAudio extends AudioBytes { transcript?: string; characters: number; complete: boolean }
/**
 * Speech as it is made, for a voice that is heard while it is still being made (MA3; docs/design/agent-host.md,
 * section 3). `formats` are what the caller can carry, in the order it prefers: `opus` is Opus packets in Ogg pages,
 * `pcm` is 16-bit little-endian mono PCM at `sampleRate`. The engine answers the first it has. Kept nowhere.
 */
export const spokenFormats = ["opus", "pcm"] as const;
export type SpokenFormat = (typeof spokenFormats)[number];
export interface SpeakStreamInput extends SpeakInput {
  formats: readonly SpokenFormat[];
  /** One authorized 16 kHz mono PCM question. Only a dedicated live-voice use may receive it. */
  liveQuestion?: Uint8Array;
}
export interface SpokenStream {
  /** Worded by the live model, available after its audio stream finishes. */
  transcript?(): string;
  format: SpokenFormat;
  /** For `pcm`: the rate the samples come at. */
  sampleRate?: number;
  /** The audio as its bytes arrive; aborting the input's signal ends it. */
  audio: AsyncIterable<Uint8Array>;
  /** Once the audio has ended: how much of the text was read, and whether that was all of it. */
  done: Promise<Pick<SpokenAudio, "characters" | "complete">>;
}
/** The shapes a picture is asked for in; the engine chooses the nearest size its model draws. */
export const imageShapes = ["square", "landscape", "portrait"] as const;
export type ImageShape = (typeof imageShapes)[number];
export interface DrawInput {
  /** Recheck permission to send this description after waiting for a provider. */
  authorize?(): Promise<void>;
  /** A use of the kind `image`, such as `office.illustration` or `office.imageIsolate`. */
  use: string;
  /** What the picture shows, in words: what the caller's permissions already let the person read. */
  prompt: string;
  /** Square unless said: a slide takes `landscape`. */
  shape?: ImageShape;
  /** Optional source image bytes for image-editing uses such as subject isolation (BP28; SAI-007). */
  sourceImage?: { bytes: Uint8Array; mediaType: string };
  /**
   * With `sourceImage`: which part of it may change, as a PNG of the same size, transparent there and opaque elsewhere
   * (the image editor, P1.4). A model takes it as guidance, so a caller that promises the rest stays keeps the rest itself.
   */
  mask?: Uint8Array;
  /** Ask the image model for a transparent PNG background when editing or isolating a subject. */
  transparentBackground?: boolean;
  /**
   * Set when the answer is laid into another picture before anyone sees it (the image editor, P1.4): a label drawn on
   * the answer's corner would be cut off there. The caller then marks what it keeps itself, with
   * `AI_DISCLOSURE_PORT.stampMedia` and a record, before it is kept. Left out, the answer comes marked (BP65).
   */
  markedByCaller?: boolean;
  priority?: "interactive" | "batch";
  signal?: AbortSignal;
  /** Optional per-person allowance this call counts against (GEN-013). */
  allowance?: ModelAllowance;
  /** Optional AI task card id for specialist override & constraints (BP59 Part M.7). */
  taskId?: string;
  /** Optional business process id or slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional workflow or process step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit model chosen on a flow step — highest precedence in the 4-layer binding stack (BP59 Part M.7). */
  flowStepModel?: ModelReference;
}
/** A picture as an engine drew it: the file in memory with its media type, kept nowhere by the models module. */
export interface DrawnImage {
  bytes: Uint8Array;
  /** `image/png` unless the engine says otherwise. */
  mediaType: string;
  /** As a generated answer's: what to tell the person beside it. */
  notices?: string[];
}
export interface TranslateInput {
  use: string; texts: string[]; from?: string; to: string;
  /** Organization glossary id and terms resolved by the requesting module for that actor and language pair. */
  glossary?: string;
  terms?: readonly { source: string; target: string }[];
  priority?: "interactive" | "batch";
  /** Check the source and destination again after waiting for a provider slot, immediately before each disclosure. */
  authorize?(): Promise<void>;
  signal?: AbortSignal;
}

/**
 * Calls a model for a use. A refusal is a `WorkspaceError`: `not_found` for a use nobody declared, `not_enabled` for a
 * use its organization turned off, `not_configured` when no model is chosen for it, `unavailable` when every model
 * it may use failed, `unsupported` for what the models module cannot do yet, each with the reason.
 */
export interface ModelService {
  /** A module can check its own non-model prerequisites before quick set-up, without starting work. */
  registerSetupCheck?(feature: string, check: (context: ExecutionContext) => Promise<Availability>): void;
  generate(input: GenerateInput, context: ExecutionContext): Promise<GenerateResult>;
  embed(input: EmbedInput, context: ExecutionContext): Promise<Embeddings>;
  /** Transcribe a recording through its declared use. Implementations without speech support answer unsupported. */
  transcribe(input: TranscribeInput, context: ExecutionContext): Promise<TranscriptResult>;
  /** A streaming engine holds its interactive slot until the input ends or the caller cancels it. */
  streamTranscribe(input: StreamTranscribeInput, context: ExecutionContext): Promise<TranscriptStream>;
  /**
   * Reads a text aloud through a use of the kind `speech` (design/voice-input.md, sections 4 and 7): the audio comes
   * back in memory and is kept nowhere. Only the text is sent to the model.
   */
  speak(input: SpeakInput, context: ExecutionContext): Promise<SpokenAudio>;
  /**
   * Reads a text aloud as a stream, in one of the formats the caller carries. Optional: an implementation without it
   * reads whole files, and a caller that needs a stream says that the use cannot serve a call.
   */
  speakStream?(input: SpeakStreamInput, context: ExecutionContext): Promise<SpokenStream>;
  /**
   * Draws one picture from a description through a use of the kind `image`: the file comes back in memory and is
   * kept nowhere. Only the description is sent to the model, with the picture to change when the caller gives one, and
   * each picture is recorded as usage.
   */
  draw(input: DrawInput, context: ExecutionContext): Promise<DrawnImage>;
  /**
   * How a use of the kind `transcription` takes speech now, for a caller that must choose a form before it has any
   * audio (MA2; docs/design/agent-host.md, section 3): whether its model gives words while audio arrives, so that it
   * is sent 16-bit PCM as a stream, or answers at the end, so that it is sent a file; and how many streams its
   * connection takes at once for one organization, each holding a place for as long as it runs. Refused as `available` is. Optional: an
   * implementation without it serves no live hearing.
   */
  hearing?(use: string, context: ExecutionContext): Promise<{ streams: boolean; concurrency: number }>;
  /** Translates an ordered batch through the organization’s configured translation use. */
  translate(input: TranslateInput, context: ExecutionContext): Promise<string[]>;
  /**
   * Whether a call for the use would be made now for the caller, and if not why: turned off, no model chosen, not
   * supported yet. A capability built on a use answers it as its own availability, so that it is not offered when
   * the use cannot serve it (AI-03). A durable-task admission can be made on a separate API process; the
   * worker still checks the use and its current policy when it actually makes the call.
   */
  available(use: string, context: ExecutionContext, execution?: "durable-task"): Promise<Availability>;
  /**
   * Whether at least one admitted model for `use` under the caller's policy and overrides satisfies `need`
   * (for example `"images-in"` for multimodal vision attachments). Makes no provider calls and never throws.
   */
  supports?(use: string, need: ModelNeed, context: ExecutionContext): Promise<boolean>;
  /**
   * Whether the workspace has at least one enabled model connection with an enabled model configured
   * (Decision 0054; BP70 / Part P.3 and BP69 X.7). Makes no provider calls and never throws when nothing is configured.
   */
  configured?(workspace: string): Promise<boolean>;
}

export const MODELS = token<ModelService>("workspace.models", "the models, called by use");

/** Shared user-facing reason returned when a model-dependent capability is checked or invoked without any configured model (BP70 / Part P.3). */
export const NO_MODEL_CONFIGURED_REASON = "Configure a model connection in Admin › Apps › AI models first.";

/** Whether the workspace has at least one configured, usable model (BP70 / Part P.3). */
export async function isModelConfigured(
  models: Pick<ModelService, "configured"> | undefined,
  workspace: string,
): Promise<boolean> {
  if (!models?.configured) return false;
  return models.configured(workspace);
}

/** Standard capability availability check for capabilities requiring any configured model (BP70 / Part P.3). */
export async function requireConfiguredModelAvailability(
  models: Pick<ModelService, "configured"> | undefined,
  context: Pick<ExecutionContext, "workspace">,
  reason = NO_MODEL_CONFIGURED_REASON,
): Promise<Availability> {
  return (await isModelConfigured(models, context.workspace))
    ? { state: "ready" }
    : { state: "not_configured", reason };
}

/** Guard for direct `run` calls on capabilities requiring any configured model (BP70 / Part P.3). */
export async function assertModelConfigured(
  models: Pick<ModelService, "configured"> | undefined,
  context: Pick<ExecutionContext, "workspace">,
  reason = NO_MODEL_CONFIGURED_REASON,
): Promise<void> {
  if (!(await isModelConfigured(models, context.workspace))) {
    throw new WorkspaceError("not_configured", reason);
  }
}

/** Reference to one provider model on a configured connection. */
export interface ModelReference {
  connection: string;
  model: string;
}

/** One role's primary model and optional fallback inside an AI configuration release (Part M / Part R). */
export interface ReleaseRoleBinding {
  model: ModelReference;
  fallback?: ModelReference;
  reasoningEffort?: ReasoningEffort;
}

/**
 * Per-role and/or per-use overrides supplied by an active AI configuration release (Part R, R.2 owner condition;
 * Wave 3 Part M / BP59). Department rollouts, sandbox replays, and A/B arms resolve roles per caller without
 * maintaining a second hand-edited set of roles.
 */
export interface ReleaseModelOverride {
  releaseId?: string;
  arm?: string;
  /** Role-level bindings for this release: applies to every use following that role. */
  roles?: Partial<Record<ModelKind, ReleaseRoleBinding>>;
  /** Narrow use-level overrides (single-use experiments or specialist models). */
  uses?: Record<string, { model: ModelReference; fallbacks?: ModelReference[]; reasoningEffort?: ReasoningEffort }>;
}

/**
 * Release resolver hook registered on `MODEL_ROLES_PORT` by an AI release manager (Part M / BP59).
 * Return `undefined` when no release overrides apply to the caller.
 */
export type ReleaseModelResolver = (input: {
  workspace: string;
  useId: string;
  roleKind: ModelKind;
  context: ExecutionContext;
}) => Promise<ReleaseModelOverride | undefined> | ReleaseModelOverride | undefined;

/** Effective binding resolved for one model call, including provenance. */
export interface ResolvedModelBinding {
  source: "flow_step" | "task_override" | "personal" | "release_use" | "rollout" | "use_override" | "release_role" | "role" | "none";
  roleKind: ModelKind;
  followsRole: boolean;
  primary?: ModelReference;
  fallbacks: ModelReference[];
  /** Effective reasoning effort resolved from the use override or role binding, when configured. */
  reasoningEffort?: ReasoningEffort;
  releaseId?: string;
  arm?: string;
  /** Resolved AI task card id when task-level override/constraints apply (BP59 Part M.7). */
  taskId?: string;
  /** Minimum structured-output confidence required before falling back to the role's main model (BP59 Part M.7/L.3). */
  minConfidence?: number;
  /** Constraint refusal reason when privateOnly/costCeilingUsd/latencyCeilingMs filtered out all candidates. */
  constraintReason?: string;
}

/** Summary of one organization model role binding returned by `ModelRolesPort.listRoles`. */
export interface ModelRoleSummary {
  role: ModelKind;
  model?: ModelReference;
  fallback?: ModelReference;
  reasoningEffort?: ReasoningEffort;
  source: "organization" | "deployment_default" | "main_model" | "unset";
}

/**
 * Port provided by `modules/models` for role-based model bindings and release-aware resolution (Part R, R.2).
 */
export interface ModelRolesPort {
  /** Registers a release-aware model resolver hook and returns an unregister function. */
  registerReleaseResolver(resolver: ReleaseModelResolver): () => void;
  /** Resolves the effective primary model and fallback chain for `(workspace, useId, callContext)`. */
  resolveBindingForCall(
    workspace: string,
    useId: string,
    callContext?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
  ): Promise<ResolvedModelBinding>;
  /** Lists the workspace's effective role bindings across all 8 roles. */
  listRoles(workspace: string): Promise<ModelRoleSummary[]>;
}

export const MODEL_ROLES_PORT = token<ModelRolesPort>(
  "workspace.models.roles",
  "role-based model bindings and release-aware resolution hook (Part R)",
);

export { compactEvidence, proofreadingSample, preservesFigures, excerpts, materialBudget, modelBatches, requestCost, textCost, textParts } from "./model-context.ts";
