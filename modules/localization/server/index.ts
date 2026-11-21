import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Which language, format region and time zone apply, for whom, and why: the setting definitions and their resolution layer by layer, the localization context of every request and task, and the language packs of every module with their overrides, validation and publishing.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const localization: ServerModule = {
  manifest: { id: "localization", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("localization is planned and not built yet.");
  },
};
