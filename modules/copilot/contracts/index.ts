/*
 * Copilot's contracts (docs/design/copilot.md, section 2): what its client, its server and its interaction adapters
 * say to each other. The context protocol an app describes its surface in is the core's (platform/core/src/surface.ts),
 * so that no app depends on Copilot to describe what it shows.
 */
export * from "./profile.ts";
export * from "./runs.ts";
