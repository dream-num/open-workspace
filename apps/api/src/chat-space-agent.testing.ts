import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { standInRuns } from "@open-workspace/chat-server/space-agent-testing";
import type { ExecutionContext } from "@open-workspace/core/context";
import { AGENT_DELEGATIONS, carryAppointment, withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SPACE_AGENT_RUNS, type SpaceAgentWake } from "@open-workspace/server-core/space-agents";
import { SHARED_FILE_ANSWERS, type SharedFileAccess, type SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import { MODELS, type ModelService } from "@open-workspace/server-core/models";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import type { KnowledgeAnswer, KnowledgePassage } from "@open-workspace/core/knowledge";

/*
 * What the space agent's scenarios need beside the server (CA1): the Matrix stand-in as the organization's homeserver,
 * and a module made for the tests that provides what Chat is built against, the keeper of appointments (AX1) and the
 * module that runs an agent, as the stand-ins of the chat module, and where a test asks the models module's stand-in.
 * The stand-in agent answers through the capability registry, so every post it makes passes the pipeline as a real
 * run's does.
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
export function spaceAgentFixture(options: {
  answers?: SharedFileAnswers; models?: ModelService;
  /** Holds people's agents to a rule that lets them change files in Drive, as Copilot's rules do, for a server without Copilot (CA5's decision log). */
  agentsChangeFiles?: boolean;
  /** Routes wakes through `chat.agent.answer` as Copilot's space-agent runner does (CA2, CA4). */
  useAnswer?: boolean;
} = {}) {
  let delegations!: AgentDelegations;
  const runs = standInRuns();
  const state: { answers?: (wake: SpaceAgentWake) => string | undefined; restored?: boolean; failures: unknown[] } = { failures: [] };
  const module: ServerModule = {
    manifest: { id: "spaceagentfixture", version: "0.0.0", platform: PLATFORM_API, testing: true,
      requires: [AGENT_DELEGATIONS],
      provides: [SPACE_AGENT_RUNS, ...(options.answers ? [SHARED_FILE_ANSWERS] : []), ...(options.models ? [MODELS] : [])], optional: [{ ...CAPABILITIES, lookup: "on-use" }, AUTHORIZATION] },
    start(_host, services) {
      delegations = services.get(AGENT_DELEGATIONS);
      if (options.answers) services.provide(SHARED_FILE_ANSWERS, options.answers);
      // The models module's stand-in, for the space agent's summaries (CA5), where the test runs without the models module.
      if (options.models) services.provide(MODELS, options.models);
      if (options.agentsChangeFiles) services.find(AUTHORIZATION)?.registerAgentLimits?.({ limit: async () => ({ access: "change", rule: "copilot.agentAppDrive", level: "default" }) });
      services.provide(SPACE_AGENT_RUNS, runs.port);
      runs.state.act = async (context, wake) => {
        const text = state.answers?.(wake);
        if (text === undefined && !options.answers && !options.useAnswer) return;
        const run = runs.wakes.at(-1)!.run;
        // As Copilot's runs do: each call's context is built field by field, in the run's chain.
        const built: ExecutionContext = { workspace: context.workspace, ...(context.role ? { role: context.role } : {}), actor: context.actor, scopes: context.scopes, channel: "automation", requestId: `call-${run}`, correlationId: run };
        const restored = state.restored ? await delegations.runAppointment(context.workspace, run) : undefined;
        const call = state.restored ? (restored ? withAppointment(built, { id: restored }) : built) : carryAppointment(context, built);
        // With answers or useAnswer given, the run gives the public answer as Copilot's does (CA2, CA4); else it posts what the test says.
        await (options.answers || options.useAnswer ? services.find(CAPABILITIES)!.execute("chat.agent.answer", { conversation: wake.space.conversation, message: wake.message }, call)
          : services.find(CAPABILITIES)!.execute("chat.message.send", { conversation: wake.space.conversation, thread: wake.thread, text }, call))
          .catch((error: unknown) => { state.failures.push(error); });
      };
      return {};
    },
  };
  return { module, delegations: () => delegations, runs, state };
}

/** Knowledge as far as these answers need it: the refund file answers "refund", the board file "margin". */
export function knowledgeStandIn(names: () => { refund: string; board: string }): SharedFileAnswers {
  const answers: Record<string, [string, string]> = { refund: ["refund", "Refunds are accepted within 30 days."], board: ["margin", "The margin is 42 percent."] };
  const matching = async (question: string, access: SharedFileAccess) => {
    const found: { id: string; text: string }[] = [];
    for (const [key, [word, text]] of Object.entries(answers)) {
      const id = names()[key as "refund" | "board"];
      if (question.toLowerCase().includes(word) && access.files.has(id) && await access.readable(id)) found.push({ id, text });
    }
    return found;
  };
  const passage = (workspace: string, id: string, text: string) => ({ id: "p-" + id, resource: { workspace, type: "drive.file", id }, revision: "1", updatedAt: 1, anchor: { kind: "paragraph", index: 0 }, text }) as unknown as KnowledgePassage;
  return {
    async answer(question, service, shared): Promise<KnowledgeAnswer> {
      const found = await matching(question, await shared());
      return found.length ? { found: true, answer: found[0].text, sources: found.map((entry) => passage(service.workspace, entry.id, entry.text)) } : { found: false, sources: [] };
    },
    async search(input, service, shared) { return { passages: (await matching(input.query ?? "", await shared())).map((entry) => passage(service.workspace, entry.id, entry.text)) }; },
  };
}
