import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Transcripts of recordings, through the speech model an administrator chooses (the models module's use transcription.speech), with speakers and revisions.
 *
 * Planned: its place and its feature are made (R1), and who may do what to its artifacts is settled in the core
 * (platform/core/src/call.ts, artifactAllows). The server lists the module without starting it until R6 gives it
 * something to do; that package removes `state`, declares its use of a model, its queue and its capabilities.
 */
export const transcription: ServerModule = {
  manifest: { id: "transcription", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("transcription is planned and not built yet (R6).");
  },
};
