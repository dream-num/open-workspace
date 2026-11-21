import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * The workspace's own assistant in the client: context from applications, an agent runtime behind a provider, tasks done as the person.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const copilot: ServerModule = {
  manifest: { id: "copilot", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("copilot is planned and not built yet.");
  },
};
