import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { AGENT_DELEGATIONS } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { WorkspaceError } from "@open-workspace/core/errors";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { delegationsStandIn } from "./delegations.testing.ts";

export { delegationsStandIn } from "./delegations.testing.ts";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. Until AX1's
 * keeper of agent delegations is merged, nothing provides AGENT_DELEGATIONS, and a meeting's host could appoint no
 * agent; this provides the stand-in keeper, so that the page's scenarios (tests/meet-agent.spec.ts) run end to end. It
 * also opens the caller's own Workspace Agent, which a person otherwise does by talking to it, through a model.
 * Removed once Identity provides the keeper.
 */

const MODULE = "meetagentfixture";
const open: CapabilityDefinition = {
  id: `${MODULE}.agent.open`, version: 1, module: MODULE, kind: "command", effect: "write", idempotent: true, execution: "inline",
  acts: [{ act: "edit", resource: "test.fixture" }], channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: ["write"] },
  description: "Opens your own Workspace Agent with this name, as your first conversation with it would. For the tests alone.",
  input: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 40 } } },
  output: { type: "object", required: ["id", "label"], properties: { id: { type: "string" }, label: { type: "string" } } },
};

export const meetAgentFixture: ServerModule = {
  manifest: { id: MODULE, version: "0.0.0", platform: PLATFORM_API, testing: true, optional: [AGENT_ACCOUNTS], provides: [AGENT_DELEGATIONS] },
  start(_context, services) {
    services.provide(AGENT_DELEGATIONS, delegationsStandIn().port);
    // A server for the tests without accounts has no agents: the module still keeps appointments there.
    const accounts = services.find(AGENT_ACCOUNTS);
    return { capabilities: [{ definition: open, async run(input, context) {
      if (!accounts) throw new WorkspaceError("not_configured", "This server has no accounts, so nobody has a Workspace Agent.");
      const account = await accounts.open(context.workspace, { id: context.actor.id, name: context.actor.name }, (input as { name: string }).name);
      return { id: account.id, label: account.label };
    } }] };
  },
};
