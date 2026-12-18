import type { ModelKind, ModelNeed } from "@open-workspace/server-core/models";
import type { Family, FoundModel } from "./providers/index.ts";
import type { ModelCapability, ModelEntry, ModelsRepository } from "./repository.ts";

/*
 * What the models a connection lists can do. Providers' lists name their models and little else, so the module keeps
 * a catalog of the families it knows, matched on the model's id (after a relay's `provider/` prefix); an
 * administrator corrects what it gets wrong, and a correction survives the next fetch of the list.
 */

/** A dedicated Live API recognizer cannot transcribe a stored recording or serve as a chat model. */
export const geminiLiveTranscriber = /^gemini-(?:transcribe-live-1|3\.5-transcribe-live)$/;

/** Native audio conversations cannot be used as text chat or as a verbatim TTS engine. */
export const geminiConversation = /^gemini-(?:[\d.]+-(?:flash-)?live|live-[\d.]+-flash|[\d.]+-flash-native-audio)(?:-preview(?:-[\d-]+)?)?$/;
export const qwenAsr = /^qwen(?:3|-audio-3\.1)-asr-flash(?:-(?:latest|\d{4}-\d{2}-\d{2}))?$/;
export const qwenConversation = /^qwen3\.8-omni-flash-realtime(?:-\d{4}-\d{2}-\d{2})?$/;
export const qwenInterpretation = /^qwen3\.8-livetranslate-flash-realtime(?:-\d{4}-\d{2}-\d{2})?$/;
export const scribeRealtime = "elevenlabs/scribe-v2-realtime";

const capable: ModelCapability[] = ["chat", "tools", "structured-output", "images-in"];
const families: [RegExp, ModelCapability[]][] = [
  [/embed|^bge[-_]/i, ["embedding"]],
  // Models that draw: OpenAI's, and the families a company's own image servers usually name.
  [/^(gpt-image|dall-e|chatgpt-image)|imagen|stable-diffusion|^sd(xl|3)|^flux/i, ["image"]],
  [geminiLiveTranscriber, ["transcription", "streaming-transcription"]],
  // OpenAI's models that hold realtime transcription sessions give words while audio arrives.
  [/^gpt-(realtime-whisper|live-transcribe|transcribe)/i, ["transcription", "streaming-transcription"]],
  [/whisper|transcri|paraformer|sensevoice|asr|nova-[23]/i, ["transcription"]],
  [/(^|[-_])tts([-_]|$)|text-to-speech|cosyvoice|kokoro|mai-voice|eleven-v\d|eleven-flash|s3-pro|drama-3/i, ["speech"]],
  [/^(o[1-9]|gpt-5)/i, [...capable, "reasoning"]],
  [/^(gpt-4o|gpt-4\.1|gpt-4-turbo|chatgpt-4o)/i, capable],
  [/^claude-(3|sonnet|opus|haiku)|^claude-[4-9]/i, capable],
  [/^claude/i, ["chat", "tools"]],
  [/^gemini/i, capable],
  [/^deepseek-reasoner|^deepseek-r1/i, ["chat", "tools", "structured-output", "reasoning"]],
  [/^deepseek/i, ["chat", "tools", "structured-output"]],
  [/^qwen3\.7-plus$/i, capable],
  [/^qwen.*-vl|^qvq/i, ["chat", "images-in"]],
  [/^qwq/i, ["chat", "reasoning"]],
  [/^qwen/i, ["chat", "tools", "structured-output"]],
  [/^glm[-_]?[4-9]|^chatglm/i, ["chat", "tools", "structured-output"]],
  [/^(kimi|moonshot)/i, ["chat", "tools", "structured-output"]],
  [/^(doubao|ep-)/i, ["chat", "tools", "structured-output"]],
  [/^(minimax|abab)/i, ["chat", "tools", "structured-output"]],
  [/^grok[-_]?[2-9]/i, ["chat", "tools", "structured-output", "images-in"]],
  [/^(llama[-_]?[34]|mistral|mixtral|codestral|command-r)/i, ["chat", "tools", "structured-output"]],
];

/**
 * Whether a provider family and model accept an adjustable reasoning-effort parameter.
 * DeepSeek direct controls thinking by choosing between model IDs (`deepseek-chat` vs `deepseek-reasoner`)
 * rather than a parameter, and arbitrary OpenAI-compatible servers may reject unknown reasoning fields.
 */
export function supportsReasoningEffort(
  family: Family,
  modelId: string,
  capabilities: readonly ModelCapability[] = [],
): boolean {
  if (capabilities.length > 0 && !capabilities.includes("chat")) return false;
  const id = (modelId.split("/").at(-1) ?? modelId).trim();
  if (!id || /^deepseek/i.test(id)) return false;
  if (family === "openai") return /^(o[1-9]|gpt-5)/i.test(id);
  if (family === "anthropic") return /^claude-(3[.-]7|sonnet-4|opus-4|[4-9])/i.test(id);
  if (family === "google") return /^gemini-(2\.5|[3-9])/i.test(id);
  return false;
}

/** What a model of this id can do, by the catalog; a model nobody knows is taken for a chat model. */
export function capabilitiesOf(found: FoundModel): ModelCapability[] {
  if (qwenInterpretation.test(found.id)) return ["live-interpretation"];
  if (geminiConversation.test(found.id) || qwenConversation.test(found.id)) return ["live-voice"];
  if (found.capabilities) return found.capabilities;
  if (found.translates) return ["translation"];
  if (found.embeds) return ["embedding"];
  const id = found.id.split("/").at(-1) ?? found.id;
  return [...(families.find(([pattern]) => pattern.test(id))?.[1] ?? ["chat"])];
}

/** A listed model as the module keeps it: previews opt in; known ones keep what was set. */
export function entryOf(connection: string, found: FoundModel, known?: ModelEntry): ModelEntry {
  const entry: ModelEntry = {
    connection, model: found.id, name: known?.name ?? found.name ?? found.id,
    capabilities: known?.corrected ? known.capabilities : capabilitiesOf(found), corrected: known?.corrected ?? false,
    enabled: known?.enabled ?? (found.id !== scribeRealtime && !geminiConversation.test(found.id) && !qwenConversation.test(found.id) && !qwenInterpretation.test(found.id)),
  };
  const contextLength = found.contextLength ?? known?.contextLength;
  if (contextLength) entry.contextLength = contextLength;
  if (known?.price) entry.price = known.price;
  return entry;
}

/** A live microphone use requires an enabled, matching transport, even for a manually corrected entry. */
export async function liveBindingProblem(store: ModelsRepository, model: ModelEntry, needs: readonly ModelNeed[]) {
  const interpret = needs.includes("live-interpretation");
  if (!interpret && !needs.includes("live-voice")) return;
  const connection = await store.connection(model.connection);
  if (!connection?.enabled || !model.enabled) return "Enable the live model and its connection before assigning it.";
  const compatible = connection.preset === "qwen"
    ? (interpret ? qwenInterpretation : qwenConversation).test(model.model)
    : !interpret && connection.preset === "google" && geminiConversation.test(model.model);
  if (!compatible) return "This connection and model do not support the requested live audio protocol.";
}

/** What a model of each kind has to be able to do. */
export const kindNeeds: Record<ModelKind, ModelCapability[]> = {
  chat: ["chat"], fast: ["chat"], vision: ["chat", "images-in"], embedding: ["embedding"], speech: ["speech"], transcription: ["transcription"], translation: ["translation"], image: ["image"],
};

/** Whether a model can serve a use of this kind with these needs. */
export const serves = (model: Pick<ModelEntry, "capabilities">, kind: ModelKind, needs: readonly ModelNeed[] = []) =>
  needs.includes("live-voice") || needs.includes("live-interpretation")
    ? kind === "speech" && needs.every(need => model.capabilities.includes(need)) :
  [...(kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[kind]), ...needs].every((capability) => model.capabilities.includes(capability as ModelCapability));
