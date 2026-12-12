import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { capability, command, query } from "./define.ts";

export const quietMentions: ConfigDefinition = {
  key: "office.mention.quiet", version: 1, type: "boolean", default: false, scopes: ["user"], effect: "live",
  label: "Silent mentions",
  description: "Mute notifications for mentions in Office text and comments and for Person and Group selections in smart tables.",
};

const preference = {
  type: "object" as const, additionalProperties: false, required: ["quiet"],
  properties: { quiet: { type: "boolean", description: "Keep new mentions silent in the Office editors." } },
};

function owner(context: ExecutionContext) {
  if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only people have personal mention settings.");
  return { organization: context.workspace, user: context.actor.id };
}

export function mentionPreferences(configuration: ConfigurationService): Capability[] {
  const key = quietMentions.key;
  return [
    capability({
      ...query, id: "office.mention.preference.get", acts: [{ act: "read", resource: "office.preference" }],
      description: "Reads the caller's silent mention preference for Office text, comments and smart table assignments in this workspace.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: preference,
    }, async (_, context) => ({ quiet: await configuration.value<boolean>(key, owner(context)) ?? false })),
    capability<{ quiet: boolean }>({
      ...command, id: "office.mention.preference.set", idempotent: true, acts: [{ act: "edit", resource: "office.preference" }],
      description: "Sets whether new mentions in the caller's Office editors are silent. Existing mentions and sharing permissions stay unchanged.",
      input: preference, output: preference,
    }, async ({ quiet }, context) => {
      const place = owner(context);
      const current = await configuration.stored(key, "user", place);
      await configuration.change(key, "user", place, { value: quiet, expectedVersion: current.version, actor: place.user }, context);
      return { quiet };
    }),
  ];
}
