import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { COPILOT_SPEECH_USE, spokenText, type ReadAloudChoice, type SpokenAnswer } from "@open-workspace/copilot-contracts";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Runs } from "./runs.ts";

/*
 * Copilot's answers read aloud (V5; VOI-022; docs/design/voice-input.md, section 7).
 *
 * - What is read is a run's answer: the text Copilot wrote for its person. The run is read as its person reads it,
 *   so another's run is not found, and of it only `answer` is taken, without Markdown's marks: not the calls, not
 *   what they gave back, not the prompt, not the instructions. The caller names a run, never a text, so nothing else
 *   can be given to the voice through here.
 * - The speech model is called by the models module, through the use `copilot.speech`: its switch, its model, the
 *   organization's policy on where speech may go, its queue and its usage. Neither the text nor the audio is kept.
 * - Whether each new answer is read by itself is the person's choice, `copilot.readAloud`, off unless they turn it
 *   on, kept by the configuration service, which an organization may lock.
 * - The device's own voice is not called from here: the page speaks with it, where `models.speech.get` says the
 *   organization allows it, and no text reaches the server for that.
 */

/** The setting that holds a person's choice of having each new answer read aloud. */
export const READ_ALOUD = "copilot.readAloud";

/** Off unless a person turns it on (VOI-022); an organization may set its own default and lock it either way. */
export const readAloudSetting: ServerConfigDefinition = {
  key: READ_ALOUD, version: 1, type: "boolean", default: false, scopes: ["organization", "user"], effect: "live",
  label: "Read Copilot's answers aloud",
  description: "Whether each new answer of Copilot is read aloud to the person as it arrives, by the organization's speech model or by the device's own voice where engines on the device are allowed. Off unless a person turns it on for themselves; the button under an answer reads that one answer either way.",
};

export interface ReadAloudParts {
  runs: Pick<Runs, "read">;
  models: Pick<ModelService, "speak" | "available">;
  configuration: ConfigurationService;
}

export function createReadAloud({ runs, models, configuration }: ReadAloudParts) {
  const person = (context: ExecutionContext) => placesOf(context.workspace, context.actor.id);

  async function choice(context: ExecutionContext): Promise<ReadAloudChoice> {
    const setting = await configuration.resolve(READ_ALOUD, person(context));
    return { readAloud: setting.value === true, may: { readAloud: !setting.locked } };
  }

  return {
    available: (context: ExecutionContext) => models.available(COPILOT_SPEECH_USE, context),
    choice,

    /** Sets the caller's own choice; `null` takes the organization's again. Refused where the organization locked it. */
    async choose(readAloud: boolean | null, context: ExecutionContext): Promise<ReadAloudChoice> {
      const at = person(context);
      const own = await configuration.stored(READ_ALOUD, "user", at);
      await configuration.changeMany("user", at, [{ key: READ_ALOUD, ...(readAloud === null ? {} : { value: readAloud }), expectedVersion: own.version, actor: context.actor.id }], context);
      return choice(context);
    },

    /** One of the caller's answers, read by the organization's speech model. */
    async speak(run: string, context: ExecutionContext, signal?: AbortSignal): Promise<SpokenAnswer> {
      const view = await runs.read(run, context);
      if (view.state === "running" || view.state === "waiting") throw new WorkspaceError("conflict", "Copilot is still writing this answer. It can be read aloud once it has ended.");
      const text = spokenText(view.answer);
      if (!text) throw new WorkspaceError("invalid_input", "This run has no answer a voice could read: it gave no text, or only code.");
      const authorize = (view.sourceSelection || view.searchSources) && (async () => {
        const current = await runs.read(run, context);
        if (current.state !== "done" || current.answer !== view.answer) throw new WorkspaceError("forbidden", "The sources of this answer are no longer available.");
      });
      const spoken = await models.speak({ use: COPILOT_SPEECH_USE, text, priority: "interactive", ...(authorize && { authorize }), ...(signal ? { signal } : {}) }, context);
      // The source conversation or file can become private while the speech model works.
      if (authorize) await authorize();
      else if (view.session.startsWith("mention-")) await runs.read(run, context);
      return {
        run: view.id, audio: Buffer.from(spoken.bytes).toString("base64"), mediaType: spoken.mediaType, size: spoken.bytes.byteLength,
        characters: spoken.characters, complete: spoken.complete,
      };
    },
  };
}
export type ReadAloud = ReturnType<typeof createReadAloud>;
