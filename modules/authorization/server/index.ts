import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * The one place that answers whether someone may do something to a resource, for every module.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const authorization: ServerModule = {
  manifest: { id: "authorization", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("authorization is planned and not built yet.");
  },
};
