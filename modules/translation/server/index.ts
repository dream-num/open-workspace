import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Translate documents and chat messages when a person asks, using the organization’s chosen models and glossary.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const translation: ServerModule = {
  manifest: { id: "translation", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("translation is planned and not built yet.");
  },
};
