import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Where an organization's data lives and may go: the regions the operator registered, which one an organization belongs to, residency policies for storing, processing and sending, the checks before protected data is handled, and moving an organization to another region as a process of its own.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const region: ServerModule = {
  manifest: { id: "region", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("region is planned and not built yet.");
  },
};
