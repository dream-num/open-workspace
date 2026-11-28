import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { platformSteps, setupCapabilities, type SetupStepDeclaration } from "@open-workspace/core/setup";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Setup } from "@open-workspace/server-core/setup";

export const agentStep: SetupStepDeclaration = {
  id: platformSteps.agent, order: 30, title: "Meet your Workspace Agent",
  description: "Meet your own agent and decide whether to keep its current identity. You can return to this step later.",
  after: [platformSteps.connection], capabilities: ["copilot.agent.get", "copilot.agent.update", setupCapabilities.finishAgent.id],
  meanwhile: "The agent cannot introduce itself in conversation until a model is ready.",
};

export function finishAgentSetup(getSetup: () => Setup | undefined): Capability {
  return {
    definition: setupCapabilities.finishAgent,
    async run(_input, context) {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators set it up.");
      const setup = getSetup();
      if (!setup) throw new WorkspaceError("not_configured", "The set-up checklist requires Admin.");
      await setup.done(context, platformSteps.agent);
      return (await setup.view(context)).steps.find((step) => step.id === platformSteps.agent)!;
    },
  };
}
