import { createHash, randomBytes } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { platformSteps, setupCapabilities, type SetupStepDeclaration } from "@open-workspace/core/setup";
import { holdToConfirmed, type Capability } from "@open-workspace/server-core/capabilities";
import type { ConfirmedAct } from "@open-workspace/core/request";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import { isReasoningEffort, type ModelKind, type ReasoningEffort, type TranscriptResult } from "@open-workspace/server-core/models";
import type { SetupProbes } from "@open-workspace/server-core/setup";
import type { Calls } from "./calls.ts";
import { entryOf, geminiLiveTranscriber, qwenAsr, scribeRealtime, serves } from "./catalog.ts";
import { speechEngineFor as sdkSpeech, type SpeechEngine } from "./engines/index.ts";
import { synthesisEngineFor as sdkSynthesis, type SynthesisEngine } from "./engines/speak.ts";
import { presetOf, presets } from "./presets.ts";
import { failureOf, providerFor as sdkProvider, type Endpoint, type FoundModel, type Provider } from "./providers/index.ts";
import type { ModelConnection, ModelEntry, ModelRef, ModelsRepository } from "./repository.ts";

/*
 * The set-up's models (FR1; ../DESIGN.md, "The set-up's models"; SET-011, SET-013). A connection is kept only once a
 * model answered through it, and that answer is the agent's first words on the page; then the administrator confirms
 * the main model proposed from it. Confirming defaults turns nothing on (decision 0054): the features step does that.
 */

export const connectionStep: SetupStepDeclaration = {
  id: platformSteps.connection, order: 20, title: "A model that works",
  description: "Connect a model provider with its key or address; it is kept once a model answered through it. It can wait: without a model the workspace works without AI.",
  capabilities: ["models.preset.list", "models.setup.connect", "models.setup.main"], deployment: true, scope: "deployment",
  meanwhile: "Nothing speaks as an agent, and no AI feature can be turned on.",
};
export const speechStep: SetupStepDeclaration = {
  id: platformSteps.speech, order: 25, title: "Speech-to-text model",
  description: "Connect or choose a speech-to-text model for voice input and meeting transcription. It can wait.",
  capabilities: ["models.model.list", "models.setup.speech", "models.setup.connectspeech"], after: [platformSteps.connection], useKinds: ["transcription"], deployment: true, scope: "deployment",
  meanwhile: "Voice input is absent and says it waits for a model for speech.",
};
export const featuresStep: SetupStepDeclaration = {
  id: platformSteps.features, order: 30, title: "Features, the few that matter",
  description: "The AI features to turn on first, each with the model it would use. Nothing is on until it is ticked and confirmed.",
  capabilities: ["models.feature.list", "models.setup.confirm"], after: [platformSteps.connection], scope: "organization",
  meanwhile: "No AI feature is on.",
};
export const setupSteps = [connectionStep, speechStep, featuresStep];

/** Presets that expose an OpenAI-compatible `/audio/transcriptions` speech-to-text endpoint. */
export const SPEECH_COMPATIBLE_PRESETS = new Set(presets.filter((preset) => preset.speechModels && preset.speechModels.length > 0).map((preset) => preset.id));

/** Presets that expose a supported text-to-speech (reading aloud) synthesis endpoint. */
export const TTS_COMPATIBLE_PRESETS = new Set(presets.filter((preset) => preset.ttsModels && preset.ttsModels.length > 0).map((preset) => preset.id));

/** How the module's own data says its steps are done: a role binding or deployment default for each kind (decision 0054, Part R). */
export function deriveSteps(probes: SetupProbes | undefined, repository: ModelsRepository) {
  const hasConfigured = (kind: ModelKind) => async (workspace: string) =>
    Boolean((await repository.role(workspace, kind))?.model) || (await repository.defaults()).some((entry) => entry.kind === kind);
  probes?.derive(connectionStep.id, hasConfigured("chat"));
  probes?.derive(speechStep.id, hasConfigured("transcription"));
}

const ADDRESS = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const MODEL_ID = /^[^\s\x00-\x1f\x7f?#\\]+$/;
/** How long listing the models and the first answer may take each: a minute, as a person waits on the page. */
const FIRST_ANSWER_MS = 60_000;
/** 0.5 seconds of silent 16 kHz mono 16-bit PCM (8,000 samples × 2 bytes) used for live transcription probing. */
const SPEECH_PROBE_PCM_BYTES = 16_000;
/** A model's id that names a smaller, quicker one. */
const SMALL = /mini|nano|flash|haiku|small|lite|turbo|fast/i;
const same = (left?: ModelRef, right?: ModelRef) => Boolean(left && right && left.connection === right.connection && left.model === right.model);

/** The models to propose from what a connection offers: the most capable chat model, a quick one, one for speech. */
export function proposalOf(entries: ModelEntry[]) {
  const ref = (entry: ModelEntry | undefined): ModelRef | undefined => entry && { connection: entry.connection, model: entry.model };
  const chat = entries.filter((entry) => entry.enabled && serves(entry, "chat"));
  const main = chat.find((entry) => serves(entry, "chat", ["tools"]) && !SMALL.test(entry.model)) ?? chat.find((entry) => !SMALL.test(entry.model)) ?? chat[0];
  const fast = chat.find((entry) => SMALL.test(entry.model) && entry !== main);
  const vision = main && serves(main, "vision") ? main : chat.find((entry) => serves(entry, "vision"));
  const speech = entries.find((entry) => entry.enabled && entry.model !== scribeRealtime && !geminiLiveTranscriber.test(entry.model) && serves(entry, "transcription"));
  return { main: ref(main), fast: ref(fast), vision: ref(vision), speech: ref(speech) };
}

const greetingPrompt = (language: string) => [
  { role: "system" as const, content: "You are the Workspace Agent of a new Open Workspace: an assistant that lives in the workspace and takes work off its person's hands. You are meeting the person who is setting the workspace up." },
  { role: "user" as const, content: `Greet me in one or two short sentences, in the language whose BCP 47 tag is ${language}. Say that the model works now and that you will help once the set-up is done. No lists, no markdown.` },
];

export function setupCapabilitiesOf(options: {
  repository: ModelsRepository; secrets: SecretStore; calls: Calls; events?: Events;
  providerFor?(endpoint: Endpoint): Provider; speechFor?(endpoint: Endpoint): SpeechEngine;
  synthesisFor?(endpoint: Endpoint): SynthesisEngine; now?(): number;
}): Capability[] {
  const { repository, secrets, events, calls } = options;
  const providerFor = options.providerFor ?? sdkProvider;
  const speechFor = options.speechFor ?? sdkSpeech;
  const synthesisFor = options.synthesisFor ?? sdkSynthesis;
  const now = options.now ?? Date.now;
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const deploymentOnly = (context: ExecutionContext) => {
    if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the deployment's administrators connect model providers and choose the deployment's models.");
  };
  async function modelOf(ref: ModelRef, kind: ModelKind) {
    const model = (await repository.models(ref.connection)).find((entry) => entry.model === ref.model);
    if (!model) throw new WorkspaceError("not_found", `The connection ${ref.connection} offers no model ${ref.model}.`);
    if (!serves(model, kind)) throw new WorkspaceError("invalid_input", `${model.model} cannot serve ${kind} uses.`);
    return model;
  }
  async function confirm(context: ExecutionContext, chosen: [ModelKind, ModelRef | undefined, ReasoningEffort | undefined][]) {
    const given = chosen.filter((entry): entry is [ModelKind, ModelRef, ReasoningEffort | undefined] => entry[1] !== undefined);
    const validated = new Map<ModelKind, ModelEntry>();
    for (const [kind, ref] of given) validated.set(kind, await modelOf(ref, kind));
    const chatRef = given.find(([kind]) => kind === "chat")?.[1];
    const chatEntry = validated.get("chat");
    const chatSupportsVision = Boolean(chatEntry && serves(chatEntry, "vision"));
    const at = now();
    await repository.atomically(async (store) => {
      for (const [kind, model, effort] of given) {
        await store.putDefault({ kind, model, changedAt: at, changedBy: context.actor.id });
        // Do not persist a redundant separate vision role binding when vision matches a vision-capable Main model.
        if (kind === "vision" && chatSupportsVision && same(model, chatRef)) {
          const existingVision = await store.role(context.workspace, "vision");
          if (existingVision && !existingVision.fallback && same(existingVision.model, model)) {
            await store.removeRole(context.workspace, "vision");
          }
          continue;
        }
        const existingRole = await store.role(context.workspace, kind);
        const fallback = existingRole?.fallback && !same(existingRole.fallback, model) ? existingRole.fallback : undefined;
        const reasoningEffort = effort !== undefined ? effort : existingRole?.reasoningEffort;
        await store.putRole({
          workspace: context.workspace,
          role: kind,
          model,
          ...(fallback ? { fallback } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          version: (existingRole?.version ?? 0) + 1,
          updatedBy: context.actor.id,
          updatedAt: at,
        });
        const fields = ["default", "model", ...(effort !== undefined ? ["reasoningEffort"] : [])];
        await events?.publish(context, "models.use.changed", { kind, role: kind, fields }, { subject: `role:${kind}` });
      }
    });
  }

  /**
   * Where a connection made from this input sends its key, for the confirmation an app's call of it asks first
   * (AGP-031), as models.connection.test binds its own: confirmed for an address and a key, it sends that key there.
   */
  const reachOf = (input: { preset: string; address?: string; key?: string }): ConfirmedAct => {
    const address = input.address?.trim() || presetOf(input.preset)?.address;
    const key = input.key?.trim();
    return { shown: address ? { audience: address } : {}, bound: { preset: input.preset, address: address ?? null, key: key ? createHash("sha256").update(key).digest("hex") : null } };
  };
  const connect = capability<{ preset: string; name?: string; address?: string; key?: string; language?: string }>(setupCapabilities.connect, async (input, context) => {
      deploymentOnly(context);
      holdToConfirmed(context, reachOf(input));
      const preset = presetOf(input.preset);
      if (!preset) throw new WorkspaceError("invalid_input", `There is no preset ${input.preset}. The presets are ${presets.map((entry) => entry.id).join(", ")}.`);
      const address = input.address?.trim() || undefined;
      if (!address && !preset.address) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its address.`);
      if (address && !ADDRESS.test(address)) throw new WorkspaceError("invalid_input", "The address is an http or https URL, such as http://models.example.internal/v1.");
      const key = input.key?.trim() || undefined;
      if (preset.key === "required" && !key) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its key.`);
      const id = `c${randomBytes(6).toString("hex")}`;
      const provider = providerFor({ preset: preset.id, family: preset.family, address: address ?? preset.address!, ...(key ? { key } : {}) });
      // Nothing is kept until a model answered: a wrong key leaves no connection, no models and no sealed secret (SUT-03).
      const refused = (error: unknown) => new WorkspaceError("precondition_failed", `${failureOf(error).message} Nothing was kept: check the key or the address and try again.`);
      let listed: FoundModel[];
      try {
        listed = await provider.listModels(AbortSignal.timeout(FIRST_ANSWER_MS));
      } catch (error) {
        throw refused(error);
      }
      const entries = listed.map((found) => entryOf(id, found));
      const proposal = proposalOf(entries);
      if (!proposal.main) throw new WorkspaceError("precondition_failed", `${preset.name} answered, and offers no model that holds a conversation. Nothing was kept.`);
      let greeting: string;
      try {
        greeting = (await provider.generate(proposal.main.model, { messages: greetingPrompt(input.language?.trim() || "en"), maxOutputTokens: 200 }, AbortSignal.timeout(FIRST_ANSWER_MS))).text.trim();
      } catch (error) {
        throw refused(error);
      }
      if (!greeting) throw new WorkspaceError("precondition_failed", `${proposal.main.model} answered with nothing. Nothing was kept: try another model or provider.`);
      const at = now();
      const keyRef = key ? await secrets.write(key) : undefined;
      const connection: ModelConnection = {
        id, name: input.name?.trim() || preset.name, preset: preset.id, ...(address && address !== preset.address ? { address } : {}), ...(keyRef ? { keyRef } : {}),
        private: preset.private ?? false, limits: { concurrency: 4, timeoutMs: 120_000 }, enabled: true, version: 1, createdAt: at, changedAt: at, changedBy: context.actor.id,
        health: { at, ok: true, models: listed.length },
      };
      try {
        await repository.atomically(async (store) => {
          await store.putConnection(connection);
          for (const entry of entries) await store.putModel(entry);
          await events?.publish(context, "models.connection.changed", { connection: id, change: "created", fields: [] }, { subject: id });
          await events?.publish(context, "models.connection.changed", { connection: id, change: "tested", fields: ["health", "models"] }, { subject: id });
        });
      } catch (error) {
        if (keyRef) await secrets.write("", keyRef).catch(() => undefined);
        throw error;
      }
      calls.queue(connection);
      const offered = Object.fromEntries(Object.entries(proposal).filter(([, ref]) => ref !== undefined));
      return { connection: { id, name: connection.name, preset: preset.id, models: listed.length }, greeting, proposal: offered };
    });

  const connectSpeech = capability<{ preset: string; kind?: "transcription" | "speech"; name?: string; address?: string; key?: string; model?: string; language?: string }>(setupCapabilities.connectSpeech, async (input, context) => {
    deploymentOnly(context);
    holdToConfirmed(context, reachOf(input));
    const kind: "transcription" | "speech" = input.kind === "speech" ? "speech" : "transcription";
    const isTts = kind === "speech";
    const preset = presetOf(input.preset);
    if (!preset) throw new WorkspaceError("invalid_input", `There is no preset ${input.preset}. The presets are ${presets.map((entry) => entry.id).join(", ")}.`);
    if (isTts ? !TTS_COMPATIBLE_PRESETS.has(preset.id) : !SPEECH_COMPATIBLE_PRESETS.has(preset.id)) {
      throw new WorkspaceError(
        "invalid_input",
        isTts
          ? `${preset.name} does not offer a supported text-to-speech synthesis endpoint. Choose OpenAI, Google Gemini, OpenRouter, OpenAI-compatible server, or Self-hosted model server instead.`
          : `${preset.name} does not offer an OpenAI-compatible /audio/transcriptions speech-to-text endpoint. Choose OpenAI, OpenRouter, Alibaba Qwen (Bailian), OpenAI-compatible server, or Self-hosted model server instead.`,
      );
    }
    const address = input.address?.trim() || undefined;
    if (!address && !preset.address) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its address.`);
    if (address && !ADDRESS.test(address)) throw new WorkspaceError("invalid_input", "The address is an http or https URL, such as http://models.example.internal/v1.");
    const key = input.key?.trim() || undefined;
    if (preset.key === "required" && !key) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its key.`);
    const manualModel = input.model?.trim() || undefined;
    if (manualModel && (!MODEL_ID.test(manualModel) || manualModel.split("/").includes(".."))) {
      throw new WorkspaceError("invalid_input", `The ${isTts ? "text-to-speech" : "transcription"} model ID cannot contain whitespace, control characters, query/fragment delimiters, backslashes, or '..' segments.`);
    }
    const id = `c${randomBytes(6).toString("hex")}`;
    const endpoint: Endpoint = { preset: preset.id, family: preset.family, address: address ?? preset.address!, ...(key ? { key } : {}) };
    const provider = providerFor(endpoint);
    const refused = (error: unknown) => new WorkspaceError("precondition_failed", `${failureOf(error).message} Nothing was kept: check the key or the address and try again.`);

    let listed: FoundModel[] = [];
    try {
      listed = await provider.listModels(AbortSignal.timeout(FIRST_ANSWER_MS));
    } catch (error) {
      const failure = failureOf(error);
      if (!manualModel || failure.status === 401 || failure.status === 403) {
        throw refused(error);
      }
      // Dedicated speech servers (such as whisper.cpp or local TTS) may omit /models; verify directly with the audio endpoint.
      listed = [];
    }

    const entries = listed.map((found) => entryOf(id, found));
    const discovered = entries.find((entry) => entry.enabled && serves(entry, kind));
    const targetModelId = manualModel ?? discovered?.model;
    if (!targetModelId) {
      throw new WorkspaceError(
        "precondition_failed",
        isTts
          ? `${preset.name} answered, and listed no text-to-speech model. Choose a built-in speech model or enter a model ID (such as gpt-4o-mini-tts or gemini-3.8-flash-tts) to probe and connect it. Nothing was kept.`
          : `${preset.name} answered, and listed no speech-to-text transcription model. Choose a built-in transcription model or enter a model ID (such as whisper-1 or whisper-large-v3) to probe and connect it. Nothing was kept.`,
      );
    }

    // Live audio probe before persisting anything: TTS synthesizes a short greeting; STT transcribes 0.5 s of silent 16 kHz PCM.
    const probeStarted = now();
    let transcript = "";
    if (isTts) {
      try {
        const spoken = await synthesisFor(endpoint).speak({
          model: targetModelId,
          text: "Hello.",
          signal: AbortSignal.timeout(FIRST_ANSWER_MS),
        });
        if (!spoken.bytes.byteLength) {
          throw new Error("The provider answered without audio.");
        }
      } catch (error) {
        const failure = failureOf(error);
        const hint = failure.status === 404
          ? ` The provider does not expose a supported text-to-speech endpoint or does not recognize model "${targetModelId}".`
          : failure.status === 400 || failure.status === 422
            ? ` Check that model "${targetModelId}" is a valid text-to-speech model for ${preset.name}.`
            : "";
        throw new WorkspaceError("precondition_failed", `Live text-to-speech probe failed for "${targetModelId}": ${failure.message}${hint} Nothing was kept: check the key, address, or model ID and try again.`);
      }
    } else {
      const probePcm = new Uint8Array(SPEECH_PROBE_PCM_BYTES);
      const language = input.language?.trim() || undefined;
      let probed: TranscriptResult;
      try {
        probed = await speechFor(endpoint).transcribe({
          model: targetModelId,
          pcm: probePcm,
          ...(language ? { language } : {}),
          signal: AbortSignal.timeout(FIRST_ANSWER_MS),
        });
      } catch (error) {
        const failure = failureOf(error);
        const route = preset.id === "qwen" && qwenAsr.test(targetModelId) ? "/chat/completions" : "/audio/transcriptions";
        const hint = failure.status === 404
          ? ` The provider does not expose an OpenAI-compatible ${route} endpoint or does not recognize model "${targetModelId}".`
          : failure.status === 400 || failure.status === 422
            ? ` Check that model "${targetModelId}" is a valid speech-to-text model for ${preset.name}.`
            : "";
        throw new WorkspaceError("precondition_failed", `Live transcription probe failed for "${targetModelId}": ${failure.message}${hint} Nothing was kept: check the key, address, or model ID and try again.`);
      }
      transcript = probed.text.trim();
    }
    const latencyMs = Math.max(0, Math.round(now() - probeStarted));

    const existingTarget = entries.find((entry) => entry.model === targetModelId);
    if (existingTarget) {
      if (!existingTarget.capabilities.includes(kind)) {
        existingTarget.capabilities = [...existingTarget.capabilities, kind];
        existingTarget.corrected = true;
      }
      existingTarget.enabled = true;
    } else {
      const built = entryOf(id, { id: targetModelId });
      if (!built.capabilities.includes(kind)) {
        built.capabilities = [...built.capabilities, kind];
        built.corrected = true;
      }
      entries.push(built);
    }

    const at = now();
    const keyRef = key ? await secrets.write(key) : undefined;
    const connection: ModelConnection = {
      id, name: input.name?.trim() || preset.name, preset: preset.id,
      ...(address && address !== preset.address ? { address } : {}), ...(keyRef ? { keyRef } : {}),
      private: preset.private ?? false, limits: { concurrency: 4, timeoutMs: 120_000 }, enabled: true, version: 1, createdAt: at, changedAt: at, changedBy: context.actor.id,
      health: { at, ok: true, models: entries.length },
    };
    const modelRef: ModelRef = { connection: id, model: targetModelId };
    try {
      await repository.atomically(async (store) => {
        await store.putConnection(connection);
        for (const entry of entries) await store.putModel(entry);
        await store.putDefault({ kind, model: modelRef, changedAt: at, changedBy: context.actor.id });
        const existingRole = await store.role(context.workspace, kind);
        const fallback = existingRole?.fallback && !same(existingRole.fallback, modelRef) ? existingRole.fallback : undefined;
        await store.putRole({
          workspace: context.workspace,
          role: kind,
          model: modelRef,
          ...(fallback ? { fallback } : {}),
          ...(existingRole?.reasoningEffort ? { reasoningEffort: existingRole.reasoningEffort } : {}),
          version: (existingRole?.version ?? 0) + 1,
          updatedBy: context.actor.id,
          updatedAt: at,
        });
        await events?.publish(context, "models.connection.changed", { connection: id, change: "created", fields: [] }, { subject: id });
        await events?.publish(context, "models.connection.changed", { connection: id, change: "tested", fields: ["health", "models"] }, { subject: id });
        await events?.publish(context, "models.use.changed", { kind, role: kind, fields: ["default", "model"] }, { subject: `role:${kind}` });
      });
    } catch (error) {
      if (keyRef) await secrets.write("", keyRef).catch(() => undefined);
      throw error;
    }
    calls.queue(connection);
    return {
      kind,
      connection: { id, name: connection.name, preset: preset.id, models: entries.length },
      model: modelRef,
      probe: {
        ok: true,
        latencyMs,
        ...(transcript ? { transcript } : {}),
      },
    };
  });

  return [
    { ...connect, confirmation: async (input: unknown, context: ExecutionContext) => { deploymentOnly(context); return reachOf(input as { preset: string; address?: string; key?: string }); } },

    { ...connectSpeech, confirmation: async (input: unknown, context: ExecutionContext) => { deploymentOnly(context); return reachOf(input as { preset: string; address?: string; key?: string }); } },

    capability<{ main: ModelRef; fast?: ModelRef; vision?: ModelRef; embedding?: ModelRef; image?: ModelRef; translation?: ModelRef; reasoningEffort?: ReasoningEffort }>(setupCapabilities.main, async (input, context) => {
      deploymentOnly(context);
      if (input.reasoningEffort !== undefined && !isReasoningEffort(input.reasoningEffort)) {
        throw new WorkspaceError("invalid_input", `Unsupported reasoning effort: ${String(input.reasoningEffort)}.`);
      }
      await confirm(context, [
        ["chat", input.main, input.reasoningEffort], ["fast", input.fast, undefined], ["vision", input.vision, undefined],
        ["embedding", input.embedding, undefined], ["image", input.image, undefined], ["translation", input.translation, undefined],
      ]);
      return input;
    }),

    capability<{ model?: ModelRef; speech?: ModelRef }>(setupCapabilities.speech, async (input, context) => {
      deploymentOnly(context);
      if (!input.model && !input.speech) {
        throw new WorkspaceError("invalid_input", "Choose at least one speech-to-text or text-to-speech model.");
      }
      await confirm(context, [["transcription", input.model, undefined], ["speech", input.speech, undefined]]);
      return input;
    }),
  ];
}
