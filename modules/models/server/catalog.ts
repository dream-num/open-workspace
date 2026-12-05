import type { ModelKind, ModelNeed } from "@open-workspace/server-core/models";
import type { FoundModel } from "./providers/index.ts";
import type { ModelCapability, ModelEntry } from "./repository.ts";

/*
 * What the models a connection lists can do. Providers' lists name their models and little else, so the module keeps
 * a catalog of the families it knows, matched on the model's id (after a relay's `provider/` prefix); an
 * administrator corrects what it gets wrong, and a correction survives the next fetch of the list.
 */

const capable: ModelCapability[] = ["chat", "tools", "structured-output", "images-in"];
const families: [RegExp, ModelCapability[]][] = [
  [/embed|^bge[-_]/i, ["embedding"]],
  // Models that draw: OpenAI's, and the families a company's own image servers usually name.
  [/^(gpt-image|dall-e|chatgpt-image)|imagen|stable-diffusion|^sd(xl|3)|^flux/i, ["image"]],
  // OpenAI's models that hold realtime transcription sessions give words while audio arrives.
  [/^gpt-(realtime-whisper|live-transcribe|transcribe)/i, ["transcription", "streaming-transcription"]],
  [/whisper|transcri|paraformer|sensevoice|asr/i, ["transcription"]],
  [/(^|[-_])tts([-_]|$)|text-to-speech/i, ["speech"]],
  [/^(o[1-9]|gpt-5)/i, [...capable, "reasoning"]],
  [/^(gpt-4o|gpt-4\.1|gpt-4-turbo|chatgpt-4o)/i, capable],
  [/^claude-(3|sonnet|opus|haiku)|^claude-[4-9]/i, capable],
  [/^claude/i, ["chat", "tools"]],
  [/^gemini/i, capable],
  [/^deepseek-reasoner|^deepseek-r1/i, ["chat", "reasoning"]],
  [/^deepseek/i, ["chat", "tools"]],
  [/^qwen.*-vl|^qvq/i, ["chat", "images-in"]],
  [/^qwq/i, ["chat", "reasoning"]],
  [/^qwen/i, ["chat", "tools", "structured-output"]],
];

/** What a model of this id can do, by the catalog; a model nobody knows is taken for a chat model. */
export function capabilitiesOf(found: FoundModel): ModelCapability[] {
  if (found.capabilities) return found.capabilities;
  if (found.translates) return ["translation"];
  if (found.embeds) return ["embedding"];
  const id = found.id.split("/").at(-1) ?? found.id;
  return [...(families.find(([pattern]) => pattern.test(id))?.[1] ?? ["chat"])];
}

/** A listed model as the module keeps it: new ones on, with the catalog's capabilities; known ones keep what was set. */
export function entryOf(connection: string, found: FoundModel, known?: ModelEntry): ModelEntry {
  const entry: ModelEntry = {
    connection, model: found.id, name: known?.name ?? found.name ?? found.id,
    capabilities: known?.corrected ? known.capabilities : capabilitiesOf(found), corrected: known?.corrected ?? false,
    enabled: known?.enabled ?? true,
  };
  const contextLength = found.contextLength ?? known?.contextLength;
  if (contextLength) entry.contextLength = contextLength;
  if (known?.price) entry.price = known.price;
  return entry;
}

/** What a model of each kind has to be able to do. */
export const kindNeeds: Record<ModelKind, ModelCapability[]> = {
  chat: ["chat"], fast: ["chat"], vision: ["chat", "images-in"], embedding: ["embedding"], speech: ["speech"], transcription: ["transcription"], translation: ["translation"], image: ["image"],
};

/** Whether a model can serve a use of this kind with these needs. */
export const serves = (model: Pick<ModelEntry, "capabilities">, kind: ModelKind, needs: readonly ModelNeed[] = []) =>
  [...(kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[kind]), ...needs].every((capability) => model.capabilities.includes(capability as ModelCapability));
