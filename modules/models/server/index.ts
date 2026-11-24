import { withPrivateConnections } from "./policy.ts";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { modelCapabilitiesOf, modelEvents } from "./admin.ts";
import { createCalls, type DeclaredUse } from "./calls.ts";
import { createFeatures, declaredFeatures, featureEvents, featureSettings } from "./features.ts";
import { MODELS_REPOSITORY } from "./repository.ts";
import { reading } from "./speech.ts";
import { tidyFeature, tidying, tidyUse } from "./tidy.ts";
import { readingChoices, voicePolicy, voiceSettings } from "./voice-settings.ts";
import { serveVoice } from "./voice.ts";

/*
 * The only place in the workspace that calls a model (decision 0018; docs/design/models.md). It provides the
 * `ModelService` every other module asks by use, keeps the deployment's connections to providers with their sealed
 * keys and the models they offer, and each organization's choice of model for every use the loaded modules declare.
 * Admin › Apps › AI models is its client side (modules/models/client). Voice input is speech recognition through it
 * (V1; docs/design/voice-input.md): the voice endpoint streams what a person says to the model of a use and the text
 * back, for the one VoiceInput every composer shares (platform/client-core/src/voice). With V5 it also tidies what was
 * said, where an organization turned that on (tidy.ts), and reads text aloud through a use of the kind speech, or says
 * that the person's device may (speech.ts).
 */
export const models: ServerModule = {
  manifest: {
    id: "models", version: "0.1.0", platform: PLATFORM_API,
    requires: [MODELS_REPOSITORY, SECRETS, TASKS, CONFIGURATION, AUDIT_LOG], optional: [EVENTS], provides: [MODELS], events: [...modelEvents, ...featureEvents],
    configuration: [...voiceSettings, ...featureSettings],
    // The module's own use: the fast text model that tidies what was said, where an organization turned that on (V5).
    models: [tidyUse],
    aiFeatures: [tidyFeature],
  },
  start(context, services) {
    const { config, modules = [] } = context;
    const repository = services.get(MODELS_REPOSITORY);
    const secrets = services.get(SECRETS);
    const tasks = services.get(TASKS);
    // Every use the loaded modules declare, read once: the manifests do not change while the server runs.
    const uses = new Map<string, DeclaredUse>(modules.flatMap((manifest) => (manifest.models ?? []).map((declaration) => [declaration.id, { declaration, module: manifest.id }] as const)));
    const configuration = services.get(CONFIGURATION);
    // A use is served only while its feature is on (decision 0054): the calls ask the features first.
    let featureRefusal: (use: DeclaredUse, workspace: string) => Promise<string | undefined> = async () => undefined;
    const calls = createCalls({ repository, secrets, tasks, uses, runsQueues: config.worker !== "off", policy: withPrivateConnections(voicePolicy(configuration, repository), configuration),
      reading: (caller) => readingChoices(configuration, caller), feature: (use, workspace) => featureRefusal(use, workspace) });
    const features = createFeatures({ repository, uses, features: declaredFeatures(modules), configuration, calls, audit: services.get(AUDIT_LOG), events: services.find(EVENTS) });
    featureRefusal = features.refusal;
    const tidy = tidying({ models: calls.service, uses, configuration });
    const speech = reading({ models: calls.service, uses, configuration });
    const voice = serveVoice(context, { calls, uses, repository, configuration, audit: services.get(AUDIT_LOG), tidies: tidy.on });
    services.provide(MODELS, calls.service);
    // Each connection's queue is there before a task of it is taken, also one left over from before a restart.
    // Features are introduced before anything is served: those that arrived, and what an upgraded organization used.
    const ready = repository.connections().then((connections) => { for (const connection of connections) calls.queue(connection); }).then(() => features.introduce());
    return ready.then(() => ({
      capabilities: [...modelCapabilitiesOf({ repository, secrets, events: services.find(EVENTS), calls, uses, featureOf: features.featureOf }), ...features.capabilities, ...voice.capabilities, ...tidy.capabilities, ...speech.capabilities],
      close: () => voice.close(),
    }));
  },
};
