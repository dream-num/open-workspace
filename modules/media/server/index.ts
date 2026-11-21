import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * An image editor and a video editor, as ordinary apps that make files.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const media: ServerModule = {
  manifest: { id: "media", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("media is planned and not built yet.");
  },
};
