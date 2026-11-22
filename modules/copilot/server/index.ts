import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * The workspace's own assistant in the client: context from applications, an agent runtime behind a provider, tasks done as the person.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const copilot: ServerModule = {
  manifest: { id: "copilot", version: "0.0.0", platform: PLATFORM_API, state: "planned",
    // Administrators can prepare this rule before the agent runtime is installed (W16, decision 0042).
    configuration: [{
      key: "copilot.agentExternalActions", version: 1, type: "enum", options: ["forbidden", "ask", "allowed"],
      label: "Agent actions outside the workspace", description: "The most an agent may do outside the workspace: forbid the action, ask first, or allow it.",
      default: "ask", scopes: ["organization", "group", "user"], narrows: true, effect: "live",
    }],
  },
  start() {
    throw new Error("copilot is planned and not built yet.");
  },
};
