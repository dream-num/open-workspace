import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { COPILOT_RUNS } from "@open-workspace/copilot-contracts";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { AG_UI_PROTOCOL, ends, fromAgUi, toAgUi, type MappingState } from "./mapping.ts";

/*
 * The AG-UI adapter (COP-11, SAT-05; protocols/ag-ui/DESIGN.md): POST /workspace-api/ag-ui takes AG-UI 1.0's
 * RunAgentInput and answers with the run's events as AG-UI events over server-sent events. A thread is a Copilot
 * conversation, a user message a prompt, the `open-workspace.context` entry of the context what the person has open,
 * and a resume entry the answer to a question the run asked. It is a module of its own that only Copilot's runs port
 * reaches: leaving it out, or an organization turning it off, touches nothing else, and no business module imports
 * the AG-UI SDK.
 */

export const AG_UI_ROUTE = "/workspace-api/ag-ui";

const statusOf: Partial<Record<ErrorCode, number>> = {
  invalid_input: 400, forbidden: 403, not_found: 404, conflict: 409, not_enabled: 403, not_configured: 503, unavailable: 503, unsupported: 501, rate_limited: 429,
};

export { AG_UI_PROTOCOL } from "./mapping.ts";

export const agui: ServerModule = {
  manifest: { id: "agui", version: "0.1.0", platform: PLATFORM_API, requires: [COPILOT_RUNS] },
  start({ app, allow }, services) {
    const runs = services.get(COPILOT_RUNS);
    app.post(AG_UI_ROUTE, {
      // For a program this is starting a run of Copilot, decided as copilot.run.start is (AGP-070).
      preHandler: allow("write", { capability: "copilot.run.start" }),
      schema: {
        summary: "Runs Copilot for an AG-UI client", tags: ["ag-ui"],
        description: `Takes AG-UI ${AG_UI_PROTOCOL}'s RunAgentInput and answers with the run's events, as AG-UI events over server-sent events. The thread is a Copilot conversation; a resume entry answers a question the run asked, with { allow }.`,
      },
    }, async (request, reply) => {
      const parsed = RunAgentInputSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ code: "invalid_input", message: `This is not an AG-UI ${AG_UI_PROTOCOL} RunAgentInput: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "the input"} ${issue.message}`).join("; ")}` });
      }
      const input = parsed.data;
      const asked = fromAgUi(input);
      if (asked.kind === "refused") return reply.code(400).send({ code: "invalid_input", message: asked.message });
      const context = contextFor(request.principal!, "http", request.id);
      let run: string;
      let after = 0;
      try {
        if (asked.kind === "prompt") {
          run = (await runs.start({ prompt: asked.prompt, session: input.threadId, ...(asked.context ? { context: asked.context } : {}) }, context)).id;
        } else {
          for (const answer of asked.answers) await runs.answer(answer.run, answer.ask, answer.allow, context);
          run = asked.answers[0].run;
          after = asked.answers[0].seq;
        }
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        const message = error.code === "internal" ? "An internal error occurred." : error.message;
        return reply.code(statusOf[error.code] ?? 500).send({ code: error.code, message });
      }
      const stop = new AbortController();
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      raw.on("close", () => stop.abort());
      const send = (event: object) => raw.write(`data: ${JSON.stringify(event)}\n\n`);
      const state: MappingState = { threadId: input.threadId, runId: input.runId, copilotRun: run, open: new Set(), closed: new Set() };
      try {
        // A resumed run is a new AG-UI run, and every AG-UI run starts by saying so.
        if (asked.kind === "resume") send(toAgUi({ type: "run.started", seq: after, run, at: Date.now(), session: input.threadId, prompt: "" }, state)[0]);
        for await (const event of runs.follow(run, after, context, stop.signal)) {
          let finished = false;
          for (const out of toAgUi(event, state)) {
            send(out);
            finished ||= ends(out);
          }
          if (finished) break;
        }
      } finally {
        raw.end();
      }
    });
    return { status: () => ({ protocol: AG_UI_PROTOCOL }) };
  },
};
