import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { glossaryChanged } from "@open-workspace/core/glossaries";
import { WorkspaceError } from "@open-workspace/core/errors";
import { catalogPublished, type CatalogMode } from "@open-workspace/core/language-packs";
import {
  localizationPreferencesCapabilities as definitions, localizationPreferencesChanged as changed, localizationSettingKeys as keys,
  type LocalizationPreferencesChanged, type LocalizationPreferencesInput, type LocalizationPreferencesReset, type LocalizationPreferencesUpdate,
} from "@open-workspace/core/localization-settings";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { GLOSSARIES, GLOSSARY_REPOSITORY } from "@open-workspace/server-core/glossaries";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { LANGUAGE_PACK_REPOSITORY } from "@open-workspace/server-core/language-packs";
import { LOCALIZATION, subjectOf } from "@open-workspace/server-core/localization";
import { PLATFORM_API, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { manageGlossaries } from "./glossaries.ts";
import { currentPacks, manageCatalogs } from "./packs.ts";
import { createPreferences, defaultLanguage, offeredLanguages, places } from "./preferences.ts";
import { catalogModeKey, fallbackKey, settings, timeZone } from "./settings.ts";
import settingsZhCN from "./settings.zh-CN.ts";

function person(context: ExecutionContext, input: LocalizationPreferencesInput) {
  const subject = subjectOf(context);
  if (!subject.user) throw new WorkspaceError("forbidden", "Personal preferences belong to the person using the workspace.");
  if (input.expectedWorkspace !== undefined && input.expectedWorkspace !== subject.workspace) {
    throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving preferences.");
  }
  return subject;
}
export const localization: ServerModule = {
  manifest: {
    id: "localization", version: "0.1.0", platform: PLATFORM_API, essential: true,
    requires: [CONFIGURATION, EVENTS, GLOSSARY_REPOSITORY, LANGUAGE_PACK_REPOSITORY], optional: [SERVER_SKILLS], provides: [LOCALIZATION, GLOSSARIES], configuration: translateSettings(settings, { "zh-CN": settingsZhCN }),
    events: [changed, glossaryChanged, catalogPublished],
    privileges: [
      {
        id: "localization.packs.manage",
        name: "Language packs & glossaries",
        description: "Validates, publishes, and rolls back language packs and manages organization translation glossaries.",
        acts: ["read", "edit", "publish", "restore"],
        resourceKinds: ["localization.catalog", "localization.glossary"],
        settingPrefixes: ["localization."],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "localization.catalog", label: "Language pack catalog", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "localization.glossary", label: "Organization glossary", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "localization.preferences", label: "Locale preferences", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  async start(_context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("localization", new URL("../skills/", import.meta.url));
    const configuration = services.get(CONFIGURATION);
    const events = services.get(EVENTS);
    const glossaries = services.get(GLOSSARY_REPOSITORY);
    services.provide(GLOSSARIES, {
      get: (workspace, id) => glossaries.get(workspace, id),
      list: (workspace, filter) => glossaries.list ? glossaries.list(workspace, filter) : Promise.resolve([]),
    });
    const deployment = await configuration.resolve(keys.allowedUiLocales);
    const configuredLanguage = await configuration.resolve(keys.uiLocale);
    const allowedUiLocales = offeredLanguages(deployment);
    const fallback = (await configuration.resolve(fallbackKey)).value as string;
    const mode = (await configuration.resolve(catalogModeKey)).value as CatalogMode;
    const packs = services.get(LANGUAGE_PACK_REPOSITORY);
    if (configuredLanguage.source !== "default" && !allowedUiLocales.includes(String(configuredLanguage.value))) {
      throw new SettingError("WORKSPACE_I18N_DEFAULT_UI_LOCALE needs a language offered by WORKSPACE_I18N_SUPPORTED_UI_LOCALES.");
    }

    const current = currentPacks(packs, mode);
    const read = createPreferences(configuration, (workspace, locale) => current.pack(workspace, locale));
    services.provide(LOCALIZATION, {
      resolve: async (subject) => (await read(subject)).context,
      defaultLanguage: (organization) => defaultLanguage(configuration, organization),
    });
    configuration.onChange("localization", async (scope, at, changes, reader, context) => {
      if (!context || (scope !== "user" && scope !== "organization")) throw new WorkspaceError("forbidden", "A localization change needs a caller in the organization.");
      const language = changes.find(({ key }) => key === keys.uiLocale)?.state.value;
      if (language !== undefined && !offeredLanguages(await reader.resolve(keys.allowedUiLocales, at)).includes(String(language))) {
        throw new WorkspaceError("forbidden", `${language} is not one of the organization's allowed interface languages.`);
      }
      const versions = Object.fromEntries(changes.map(({ key, state }) => [key.slice("localization.".length), state.version]));
      await events.publish<LocalizationPreferencesChanged>(context, changed.type, { scope, versions });
    });

    async function view(input: LocalizationPreferencesInput, context: ExecutionContext) {
      const { preferences, allowedUiLocales, workspace, context: resolved } = await read(person(context, input), input.deviceTimeZone);
      return { preferences, allowedUiLocales, workspace, context: resolved };
    }
    const capabilities: Capability[] = [{
      definition: definitions.get, run: (input, context) => view(input as LocalizationPreferencesInput, context),
    }, {
      definition: definitions.update,
      async run(input, context) {
        const request = input as unknown as LocalizationPreferencesUpdate;
        if (request.deviceTimeZone !== undefined) timeZone(request.deviceTimeZone);
        const updates = Object.entries(request.changes).map(([field, change]) => ({ key: keys[field as keyof typeof request.changes], ...change, actor: context.actor.id }));
        await configuration.changeMany("user", places(person(context, request)), updates, context);
        return view(request, context);
      },
    }, {
      definition: definitions.reset,
      async run(input, context) {
        const request = input as unknown as LocalizationPreferencesReset;
        if (request.deviceTimeZone !== undefined) timeZone(request.deviceTimeZone);
        const updates = Object.entries(request.expectedVersions).map(([field, expectedVersion]) => ({ key: keys[field as keyof typeof request.expectedVersions], expectedVersion, actor: context.actor.id }));
        await configuration.changeMany("user", places(person(context, request)), updates, context);
        return view(request, context);
      },
    }, {
      definition: definitions.explain,
      async run(input, context) {
        const request = input as LocalizationPreferencesInput;
        const { context: resolved, trace } = await read(person(context, request), request.deviceTimeZone);
        return { context: resolved, trace };
      },
    }];
    capabilities.push(...manageGlossaries(glossaries, events), ...manageCatalogs({ repository: packs, events, glossaries, mode, changed: current.changed }));
    return { capabilities, status: () => ({ allowedUiLocales, fallback }) };
  },
};
