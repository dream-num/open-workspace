import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { DEFAULT_MAIL_UNDO_SECONDS, mailUndoSeconds, type MailUndoPreference, type MailUndoSeconds } from "@open-workspace/mail-contracts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";
import { undoSettingZhCN } from "./undo-settings.zh-CN.ts";

export const undoSettingKey = "mail.undoSendSeconds";
export const undoPreferenceSetting: ServerConfigDefinition = {
  key: undoSettingKey, version: 1, type: "enum", scopes: ["organization", "user"], effect: "live", retainResetVersion: true,
  label: "Undo Send period", description: "How long Mail waits before submitting a message. Members follow this default until they choose their own period.",
  default: String(DEFAULT_MAIL_UNDO_SECONDS), options: mailUndoSeconds.map(String),
  optionLabels: Object.fromEntries(mailUndoSeconds.map(seconds => [seconds, `${seconds} seconds`])),
  translations: { "zh-CN": undoSettingZhCN },
};

function place(context: ExecutionContext) {
  if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "A personal mail preference requires a member.");
  // Personal configuration keys otherwise follow the same account between workspaces.
  return { organization: context.workspace, user: JSON.stringify([context.workspace, context.actor.id]) };
}

export function undoPreferences(configuration: ConfigurationService | undefined, events?: Events) {
  function config() {
    if (!configuration) throw new WorkspaceError("not_configured", "Mail settings are unavailable.");
    return configuration;
  }
  async function get(context: ExecutionContext): Promise<MailUndoPreference> {
    const at = place(context);
    const snapshot = await config().snapshot(at);
    const [organization, personal, effective] = await Promise.all([
      snapshot.resolve(undoSettingKey, at, "user"), snapshot.stored(undoSettingKey, "user", at), snapshot.resolve(undoSettingKey, at),
    ]);
    return { workspace: context.workspace, member: context.actor.id, organizationSeconds: Number(organization.value) as MailUndoSeconds,
      personalSeconds: personal.value === undefined ? null : Number(personal.value) as MailUndoSeconds,
      effectiveSeconds: Number(effective.value) as MailUndoSeconds, version: personal.version,
      ...(effective.locked && { lockedReason: effective.locked.reason }) };
  }
  return {
    get,
    async seconds(context: ExecutionContext) {
      return configuration ? Number(await configuration.value<string>(undoSettingKey, place(context))) : DEFAULT_MAIL_UNDO_SECONDS;
    },
    async update(context: ExecutionContext, seconds: MailUndoSeconds | null, expectedVersion: number, expectedWorkspace: string, expectedMember: string) {
      if (context.workspace !== expectedWorkspace || context.actor.id !== expectedMember)
        throw new WorkspaceError("conflict", "The active workspace or member changed. Reload Mail before saving your preferences.");
      await config().change(undoSettingKey, "user", place(context), {
        value: seconds === null ? undefined : String(seconds), expectedVersion, actor: context.actor.id,
        afterWrite: async ({ version }) => {
          await events?.publish(context, "mail.undo.preference.changed", { version }, { subject: context.actor.id });
        },
      }, context);
      return get(context);
    },
  };
}
