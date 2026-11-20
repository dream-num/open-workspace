import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const sites: ServerModule = {
  manifest: { id: "sites", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("sites is planned and not built yet.");
  },
};
