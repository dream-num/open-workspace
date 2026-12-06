import { createHash, randomBytes } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { platformSteps, setupCapabilities, type SetupStepDeclaration } from "@open-workspace/core/setup";
import { holdToConfirmed, type Capability } from "@open-workspace/server-core/capabilities";
import type { ConfirmedAct } from "@open-workspace/core/request";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelKind } from "@open-workspace/server-core/models";
import type { SetupProbes } from "@open-workspace/server-core/setup";
import type { Calls } from "./calls.ts";
import { entryOf, serves } from "./catalog.ts";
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
  capabilities: ["models.preset.list", "models.setup.connect", "models.setup.main"], deployment: true,
  meanwhile: "Nothing speaks as an agent, and no AI feature can be turned on.",
};
export const speechStep: SetupStepDeclaration = {
  id: platformSteps.speech, order: 25, title: "A model for speech",
  description: "A model that turns speech into text, for voice input. The same connection may serve it. It can wait.",
  capabilities: ["models.model.list", "models.setup.speech"], after: [platformSteps.connection], useKinds: ["transcription"], deployment: true,
  meanwhile: "Voice input is absent and says it waits for a model for speech.",
};
export const featuresStep: SetupStepDeclaration = {
  id: platformSteps.features, order: 40, title: "Features, the few that matter",
  description: "The AI features to turn on first, each with the model it would use. Nothing is on until it is ticked and confirmed.",
  capabilities: ["models.feature.list", "models.setup.confirm"], after: [platformSteps.connection],
  meanwhile: "No AI feature is on.",
};
export const setupSteps = [connectionStep, speechStep, featuresStep];

/** How the module's own data says its steps are done: a role binding or deployment default for each kind (decision 0054, Part R). */
export function deriveSteps(probes: SetupProbes | undefined, repository: ModelsRepository) {
  const hasConfigured = (kind: ModelKind) => async (workspace: string) =>
    Boolean((await repository.role(workspace, kind))?.model) || (await repository.defaults()).some((entry) => entry.kind === kind);
  probes?.derive(connectionStep.id, hasConfigured("chat"));
  probes?.derive(speechStep.id, hasConfigured("transcription"));
}

const ADDRESS = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
/** How long listing the models and the first answer may take each: a minute, as a person waits on the page. */
const FIRST_ANSWER_MS = 60_000;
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
  const speech = entries.find((entry) => entry.enabled && serves(entry, "transcription"));
  return { main: ref(main), fast: ref(fast), vision: ref(vision), speech: ref(speech) };
}

const greetingPrompt = (language: string) => [
  { role: "system" as const, content: "You are the Workspace Agent of a new Open Workspace: an assistant that lives in the workspace and takes work off its person's hands. You are meeting the person who is setting the workspace up." },
  { role: "user" as const, content: `Greet me in one or two short sentences, in the language whose BCP 47 tag is ${language}. Say that the model works now and that you will help once the set-up is done. No lists, no markdown.` },
];

export function setupCapabilitiesOf(options: {
  repository: ModelsRepository; secrets: SecretStore; calls: Calls; events?: Events; providerFor?(endpoint: Endpoint): Provider; now?(): number;
}): Capability[] {
  const { repository, secrets, events, calls } = options;
  const providerFor = options.providerFor ?? sdkProvider;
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
  async function confirm(context: ExecutionContext, chosen: [ModelKind, ModelRef | undefined][]) {
    const given = chosen.filter((entry): entry is [ModelKind, ModelRef] => entry[1] !== undefined);
    const validated = new Map<ModelKind, ModelEntry>();
    for (const [kind, ref] of given) validated.set(kind, await modelOf(ref, kind));
    const chatRef = given.find(([kind]) => kind === "chat")?.[1];
    const chatEntry = validated.get("chat");
    const chatSupportsVision = Boolean(chatEntry && serves(chatEntry, "vision"));
    const at = now();
    await repository.atomically(async (store) => {
      for (const [kind, model] of given) {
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
        await store.putRole({
          workspace: context.workspace,
          role: kind,
          model,
          ...(fallback ? { fallback } : {}),
          version: (existingRole?.version ?? 0) + 1,
          updatedBy: context.actor.id,
          updatedAt: at,
        });
        await events?.publish(context, "models.use.changed", { kind, role: kind, fields: ["default", "model"] }, { subject: `role:${kind}` });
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
  return [
    { ...connect, confirmation: async (input: unknown, context: ExecutionContext) => { deploymentOnly(context); return reachOf(input as { preset: string }); } },

    capability<{ main: ModelRef; fast?: ModelRef; vision?: ModelRef }>(setupCapabilities.main, async (input, context) => {
      deploymentOnly(context);
      await confirm(context, [["chat", input.main], ["fast", input.fast], ["vision", input.vision]]);
      return input;
    }),

    capability<{ model: ModelRef }>(setupCapabilities.speech, async (input, context) => {
      deploymentOnly(context);
      await confirm(context, [["transcription", input.model]]);
      return input;
    }),
  ];
}
