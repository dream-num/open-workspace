import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { standInDelegations, standInRuns } from "@open-workspace/chat-server/space-agent-testing";
import type { ExecutionContext } from "@open-workspace/core/context";
import { AGENT_DELEGATIONS, HOST_ACTS, carryAppointment } from "@open-workspace/server-core/agent-delegations";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SPACE_AGENT_RUNS, type SpaceAgentWake } from "@open-workspace/server-core/space-agents";

/*
 * What the space agent's scenarios need beside the server (CA1): the Matrix stand-in as the organization's homeserver,
 * and a module made for the tests that provides what Chat is built against, the keeper of appointments (AX1) and the
 * module that runs an agent, as the stand-ins of the chat module. The stand-in agent answers through the capability
 * registry, so every post it makes passes the pipeline as a real run's does.
 */

export const MATRIX_KEY = "chat-space-agent-test-key";

/** The stand-in homeserver as a program of its own, on a free port. */
export async function homeserver(context: TestContext) {
  const script = fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

/**
 * The fixture module. `answers` is what the stand-in agent replies to a wake, or nothing to stay silent; `restored`
 * makes its calls as a run restored from storage makes them, with no mark and known by its binding alone.
 */
export function spaceAgentFixture() {
  // Ends are told after the call that made them, as on a machine other than the one that ended them.
  const delegations = standInDelegations({ later: true });
  const runs = standInRuns();
  const state: { answers?: (wake: SpaceAgentWake) => string | undefined; restored?: boolean; failures: unknown[] } = { failures: [] };
  const module: ServerModule = {
    manifest: { id: "spaceagentfixture", version: "0.0.0", platform: PLATFORM_API, testing: true, provides: [AGENT_DELEGATIONS, HOST_ACTS, SPACE_AGENT_RUNS], optional: [{ ...CAPABILITIES, lookup: "on-use" }] },
    start(_host, services) {
      services.provide(AGENT_DELEGATIONS, delegations.port);
      services.provide(HOST_ACTS, delegations.hostActs);
      services.provide(SPACE_AGENT_RUNS, runs.port);
      runs.state.act = async (context, wake) => {
        const text = state.answers?.(wake);
        if (text === undefined) return;
        const run = runs.wakes.at(-1)!.run;
        // As Copilot's runs do: each call's context is built field by field, in the run's chain.
        const built: ExecutionContext = { workspace: context.workspace, ...(context.role ? { role: context.role } : {}), actor: context.actor, scopes: context.scopes, channel: "automation", requestId: `call-${run}`, correlationId: run };
        await services.find(CAPABILITIES)!.execute("chat.message.send", { conversation: wake.space.conversation, thread: wake.thread, text }, state.restored ? built : carryAppointment(context, built))
          .catch((error: unknown) => { state.failures.push(error); });
      };
      return {};
    },
  };
  return { module, delegations, runs, state };
}
