import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Calendars, events, free and busy, invitations.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const calendar: ServerModule = {
  manifest: { id: "calendar", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("calendar is planned and not built yet.");
  },
};
