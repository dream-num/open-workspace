import { flowOperations, type FlowRunView } from "@open-workspace/automation-contracts";
import { agentOperations, type FlowSkill } from "@open-workspace/automation-contracts/agents";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { A2A_ROUTE, CARD_PATH, cardOf, errorOfRefusal, messageInput, requestOf, rpcCodes, rpcError, settled, taskOf, versionTaken, type RpcId } from "./mapping.ts";

/*
 * The A2A adapter (F4; protocols/a2a/DESIGN.md): flows people offered to agents, as the skills of one agent over the
 * Agent2Agent protocol 1.0, JSON-RPC binding. GET /.well-known/agent-card.json answers the public card, which names
 * no organization and no flow; POST /workspace-api/a2a takes SendMessage, GetTask, CancelTask and
 * GetExtendedAgentCard as the caller its bearer token names, and runs each through the catalog's pipeline:
 * `automation.agent.list`, `automation.flow.run`, `automation.run.get`, `automation.run.cancel`. It holds no state
 * and no rule of its own: a run runs as whoever turned its flow on, and only they may start it, here as anywhere.
 */

export { A2A_ROUTE, CARD_PATH } from "./mapping.ts";

/** How long SendMessage waits for the run to finish or wait before it answers the task as it stands. */
const BLOCKING_MS = 30_000;

export const a2a: ServerModule = {
  manifest: { id: "a2a", version: "0.1.0", platform: PLATFORM_API, requires: [CAPABILITIES] },
  start({ app, allow, config }, services) {
    const registry = services.get(CAPABILITIES);
    const origin = () => new URL(config.url ?? `http://localhost:${config.port}`).origin;

    // The public card is what an agent reads before it has a token: it names nothing of any organization.
    app.get(CARD_PATH, { schema: { hide: true } }, async (_request, reply) => reply.header("Cache-Control", "public, max-age=3600").send(cardOf(origin())));

    app.post(A2A_ROUTE, {
      // An adapter: everything below runs capabilities through the registry, which decides each call (AGP-070).
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Runs flows for an A2A client", tags: ["a2a"],
        description: "The Agent2Agent protocol 1.0, JSON-RPC binding, with the header A2A-Version: 1.0: SendMessage runs the caller's flow that the message's metadata.skill names (or their only one) with its data part, or its text for a flow that asks for one text value; GetTask and CancelTask follow and cancel that run; GetExtendedAgentCard lists the caller's flows offered to agents as skills. Streaming and push notifications are not offered.",
      },
    }, async (request, reply) => {
      const send = (body: unknown) => reply.code(200).header("Content-Type", "application/json").header("A2A-Version", "1.0").send(body);
      const parsed = requestOf(request.body);
      if ("error" in parsed) return send(parsed);
      const { id, method, params } = parsed;
      if (!versionTaken(request.headers["a2a-version"])) return send(rpcError(id, rpcCodes.versionNotSupported, "This agent speaks A2A 1.0: send the header A2A-Version: 1.0."));
      const context = contextFor(request.principal!, "http", request.id);
      const call = <T>(capability: string, input: object) => registry.execute(capability, input, context) as Promise<T>;
      const run = (task: string) => call<FlowRunView>(flowOperations.getRun.id, { id: task });
      const refused = (error: unknown, about: "task" | "message", rpc: RpcId = id) => {
        if (!isWorkspaceError(error)) throw error;
        const message = error.code === "internal" ? "An internal error occurred." : error.message;
        return send(errorOfRefusal(rpc, error.code, message, about));
      };

      if (method === "GetExtendedAgentCard") {
        try { return send({ jsonrpc: "2.0", id, result: cardOf(origin(), await call<FlowSkill[]>(agentOperations.list.id, {})) }); } catch (error) { return refused(error, "message"); }
      }
      if (method === "GetTask" || method === "CancelTask") {
        const task = params.id;
        if (typeof task !== "string" || !task) return send(rpcError(id, rpcCodes.invalidParams, "params.id names the task."));
        try {
          if (method === "CancelTask") await call(flowOperations.cancelRun.id, { id: task });
          return send({ jsonrpc: "2.0", id, result: taskOf(await run(task)) });
        } catch (error) { return refused(error, "task"); }
      }
      if (method === "SendMessage") {
        let skills: FlowSkill[];
        try { skills = await call<FlowSkill[]>(agentOperations.list.id, {}); } catch (error) { return refused(error, "message"); }
        const asked = messageInput(params, skills);
        if ("code" in asked) return send(rpcError(id, asked.code, asked.message));
        try {
          const started = await call<{ run: string }>(flowOperations.run.id, { id: asked.skill.id, mode: "live", input: asked.input });
          let current = await run(started.run);
          // Unless the client asked to be answered at once, the answer waits for the run to end or to wait, for a while.
          const immediately = (params.configuration as { returnImmediately?: unknown } | undefined)?.returnImmediately === true;
          const until = Date.now() + BLOCKING_MS;
          while (!immediately && !settled(current.state) && Date.now() < until && !request.raw.destroyed) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            current = await run(started.run);
          }
          return send({ jsonrpc: "2.0", id, result: { task: taskOf(current) } });
        } catch (error) { return refused(error, "message"); }
      }
      const known = ["SendStreamingMessage", "SubscribeToTask", "ListTasks", "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"];
      if (known.includes(method)) return send(rpcError(id, method.includes("PushNotification") ? rpcCodes.pushNotificationNotSupported : rpcCodes.unsupportedOperation, `${method} is not offered by this agent.`));
      return send(rpcError(id, rpcCodes.methodNotFound, `There is no method ${method}.`));
    });
    return { status: () => ({ protocol: "A2A 1.0" }) };
  },
};
