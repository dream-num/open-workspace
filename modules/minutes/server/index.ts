import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Minutes of a meeting written by a model from its transcript (the models module's use minutes.summary), with evidence for every point and a person's edits kept.
 *
 * Planned: its place and its feature are made (R1), and who may do what to its artifacts is settled in the core
 * (platform/core/src/call.ts, artifactAllows). The server lists the module without starting it until R7 gives it
 * something to do; that package removes `state`, declares its use of a model, its queue and its capabilities.
 */
export const minutes: ServerModule = {
  manifest: { id: "minutes", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("minutes is planned and not built yet (R7).");
  },
};
