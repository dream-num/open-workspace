import type { ConfigLayer } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { automaticTranslationChanged, translationSettingKeys, type AutomaticTranslation, type TranslationLevel } from "@open-workspace/core/translation";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";

/*
 * Automatic translation at three levels (A5; CHAT-016, CFG-04, CAT-45; decision 0053, point 3). The setting is a
 * preference, not a limit: off by default, the deployment's value is the organizations' default, an organization's is
 * its members' default, and a person's own value decides for them. A level fixes it for the levels below with a lock:
 * an organization with the lock the configuration service keeps beside its value; the deployment, whose values come
 * from its environment and carry no lock there, with a variable of its own, `WORKSPACE_TRANSLATION_AUTOMATIC_LOCK`,
 * whose text is the reason. While the deployment locks it, an organization's or a person's change is refused with that
 * reason, and the deployment's value holds for everyone.
 */

const { automatic: AUTOMATIC, automaticLock: LOCK } = translationSettingKeys;

export const automaticSettings: ServerConfigDefinition[] = [{
  key: AUTOMATIC, version: 1, type: "boolean", default: false, scopes: ["organization", "user"], effect: "live",
  label: "Automatic translation in Chat",
  description: "Shows Chat messages written in another language translated into each reader's language, with the original one click away. The deployment's value is the organizations' default and an organization's is its members'; each person may turn it on or off for themselves unless a level above locked it. Offered only where a translator serves Translation in Chat.",
}, {
  key: LOCK, version: 1, type: "string", scopes: [], effect: "live",
  label: "Lock on automatic translation",
  description: "The reason the deployment fixes automatic translation in Chat at its own value for every organization and person. Empty: organizations and people choose.",
}];

const levelOf = (layer: ConfigLayer): TranslationLevel => layer === "default" ? "default" : layer === "file" || layer === "environment" ? "deployment"
  : layer === "user" ? "person" : "organization";
const words: Record<TranslationLevel, string> = { default: "the workspace", deployment: "the deployment", organization: "the organization", person: "the person" };

export interface AutomaticTranslations {
  /** The caller's automatic translation, with where it comes from and what they may change. */
  state(context: ExecutionContext): Promise<AutomaticTranslation>;
  /** The caller turns it on or off for themselves, or with null takes their organization's default again. */
  set(context: ExecutionContext, value: boolean | null, expectedVersion: number): Promise<AutomaticTranslation>;
  /** Whether it is on for the caller now. */
  on(context: ExecutionContext): Promise<boolean>;
}

export function automaticTranslations(configuration: ConfigurationService | undefined, events: Events): AutomaticTranslations {
  const at = (context: ExecutionContext) => placesOf(context.workspace, context.actor.id);
  /** The deployment's lock, with its value, which then holds for everyone. */
  async function deploymentLock() {
    if (!configuration) return undefined;
    const lock = await configuration.resolve(LOCK);
    const reason = typeof lock.value === "string" ? lock.value.trim() : "";
    if (!reason) return undefined;
    return { reason, value: (await configuration.value<boolean>(AUTOMATIC)) === true };
  }
  configuration?.onChange("translation", async (_scope, _at, settings) => {
    if (!settings.some(({ key }) => key === AUTOMATIC)) return;
    const lock = await deploymentLock();
    if (lock) throw new WorkspaceError("forbidden", `${AUTOMATIC} is locked by the deployment: ${lock.reason}`);
  });

  const service: AutomaticTranslations = {
    async state(context) {
      if (!configuration) return { value: false, level: "default", version: 0 };
      const own = await configuration.stored(AUTOMATIC, "user", at(context));
      const mine = typeof own.value === "boolean" ? { own: own.value } : {};
      const lock = await deploymentLock();
      if (lock) return { value: lock.value, level: "deployment", locked: { level: "deployment", reason: lock.reason }, ...mine, version: own.version };
      const effective = await configuration.resolve(AUTOMATIC, at(context));
      const locked = effective.locked && effective.locked.by !== "user" ? { level: levelOf(effective.locked.by), reason: effective.locked.reason } : undefined;
      return { value: effective.value === true, level: levelOf(effective.source), ...(locked ? { locked } : {}), ...mine, version: own.version };
    },
    async set(context, value, expectedVersion) {
      if (!configuration) throw new WorkspaceError("not_configured", "Automatic translation needs the configuration service.");
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Automatic translation is a person's own setting.");
      const before = await service.state(context);
      // The configuration service refuses a person's change under a lock too; this says which level locked it, in words.
      if (before.locked) throw new WorkspaceError("forbidden", `Automatic translation is locked by ${words[before.locked.level]}: ${before.locked.reason}`);
      await configuration.change(AUTOMATIC, "user", at(context), {
        ...(value === null ? {} : { value }), expectedVersion, actor: context.actor.id,
        afterWrite: async ({ version }) => { await events.publish(context, automaticTranslationChanged.type, { value, version }); },
      }, context);
      return service.state(context);
    },
    async on(context) {
      return (await service.state(context)).value;
    },
  };
  return service;
}
