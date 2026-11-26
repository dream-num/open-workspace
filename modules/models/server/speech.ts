import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { SPEECH_STATE, speechStateSchema, type SpeechState, type VoiceEngine } from "@open-workspace/core/voice";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ModelService } from "@open-workspace/server-core/models";
import type { DeclaredUse } from "./calls.ts";
import { readingChoices, voiceChoices } from "./voice-settings.ts";

/*
 * What reads aloud for a person (V5; VOI-022; docs/design/voice-input.md, section 7). A module that reads text aloud
 * declares a use of the kind `speech` and calls `ModelService.speak` with it; its page asks here first what would
 * read, since the answer may be the device itself.
 *
 * The engines are the ones voice input is given, settled the same way (`voiceChoices`): what the deployment lists,
 * the organization's switch for the device, on unless turned off, and its switch for the device maker's service, off
 * unless turned on. `server` is a speech model the organization configured, which the server calls. `device` is a
 * voice on the person's device: the client speaks, and the text never reaches the server for it. `vendor` is a voice
 * of the browser's or the phone's maker, which sends the text to that company: it is given only where the
 * organization turned that service on, and never where speech is kept in the company. Nothing here reaches a maker's
 * service by itself, and a client that is told `device` keeps to voices that work on the device.
 */

export interface SpeechOptions {
  models: ModelService;
  uses: ReadonlyMap<string, DeclaredUse>;
  configuration: ConfigurationService;
}

export function reading({ models, uses, configuration }: SpeechOptions) {
  async function state(context: ExecutionContext, input: { use: string; voices?: VoiceEngine[] }): Promise<SpeechState> {
    const use = uses.get(input.use);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
    if (use.declaration.kind !== "speech") throw new WorkspaceError("invalid_input", `${use.declaration.label} (${input.use}) is not a use that reads text aloud.`);
    const [choices, { maxCharacters }] = await Promise.all([voiceChoices(configuration, context), readingChoices(configuration, context)]);
    const base = { use: input.use, engines: choices.engines, maxCharacters };
    let server: string | undefined;
    // The first engine, in the order the person and the organization prefer, that can read now.
    for (const engine of choices.engines) {
      if (engine === "server") {
        const ready = await models.available(input.use, context);
        if (ready.state === "ready") return { ...base, state: "ready", engine };
        server = ready.reason;
      } else if (input.voices?.includes(engine) && !(engine === "vendor" && choices.companyOnly)) {
        return { ...base, state: "ready", engine };
      }
    }
    const device = choices.engines.includes("device")
      ? "This device has no voice of its own that reads on the device."
      : "Your organization does not allow the device's own voice; an administrator allows it in Admin › Apps › Models.";
    return { ...base, state: "unavailable", reason: [server ?? "Your organization allows no speech model to read aloud.", device].join(" ") };
  }

  const definition: CapabilityDefinition = {
    id: SPEECH_STATE, version: 1, module: "models", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
    acts: [{ act: "read", resource: "models.use" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: it says what would read aloud on a person's device, which a flow has none of." },
    description: "What reads text aloud for the caller in one use of the kind speech (such as copilot.speech): server, a speech model the organization configured and the workspace calls; device, a voice on the caller's own device, with which the client speaks and no text leaves it; vendor, a voice of the device maker's service, only where the organization turned that service on. Answers the engine that would read now, the engines the organization allows, the most characters read at once, or why nothing can read. It reads nothing aloud itself.",
    input: {
      type: "object", required: ["use"], additionalProperties: false,
      properties: {
        use: { type: "string", description: "The use, as its module declared it." },
        voices: { type: "array", uniqueItems: true, items: { enum: ["device", "vendor"] }, description: "The voices the caller's device has: device for one that reads on the device, vendor for one of its maker's service. Without them only a speech model counts." },
      },
    },
    output: speechStateSchema,
  };
  const capability: Capability = { definition, run: ((input: { use: string; voices?: VoiceEngine[] }, context: ExecutionContext) => state(context, input)) as Capability["run"] };
  return { state, capabilities: [capability] };
}
