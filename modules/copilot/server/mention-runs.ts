import type { RunView } from "@open-workspace/copilot-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import type { Runs } from "./runs.ts";

function terminal(run: RunView): AgentRunUpdate | undefined {
  if (run.state === "done") return { state: "completed", answer: run.answer };
  if (run.state === "failed") return { state: "failed", reason: run.error ?? "The agent stopped before it answered." };
  if (run.state === "cancelled") return { state: "cancelled" };
}

/** The task follows its author's run. Automation owns the thread and decides who may see its answer. */
export function createMentionRuns(runs: Runs): AgentRuns {
  return {
    async start(request, context, report, signal) {
      if (signal?.aborted) return report({ state: "cancelled" });
      if ("tools" in request) throw new WorkspaceError("not_configured", "Own-tool runs from an outside chat platform are unavailable.");
      const stop = new AbortController();
      const running = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      let run: RunView & { resumeAfter?: number };
      try {
        run = await runs.start({ prompt: request.prompt }, { ...context, taskId: request.task }, request, running);
      } catch (error) {
        if (running.aborted) return report({ state: "cancelled" });
        return report({ state: "failed", reason: error instanceof Error ? error.message : String(error) });
      }
      try {
        if (run.resumeAfter !== undefined) {
          const ended = terminal(run);
          if (ended) return await report(ended);
        }
        let ask = run.resumeAfter !== undefined ? run.ask : undefined;
        if (!running.aborted) {
          await report(ask
            ? { state: "waiting_for_input", question: ask.question, ask: ask.id }
            : { state: "running" });
        }
        for await (const event of runs.follow(request.task, run.resumeAfter ?? 0, context, running)) {
          if (running.aborted) break;
          if (event.type === "ask" || event.type === "answered") {
            // Several calls can ask together. Once the first settles, offer the oldest still waiting.
            const current = (await runs.read(request.task, context)).ask;
            if (current && current.id !== ask?.id) await report({ state: "waiting_for_input", question: current.question, ask: current.id });
            ask = current;
          }
          if (event.type === "state" && event.state === "running") {
            ask = undefined;
            await report({ state: "running" });
          }
          if (event.type === "run.finished") break;
        }
        if (running.aborted) {
          await runs.cancel(request.task, context);
          return await report({ state: "cancelled" });
        }
        const ended = terminal(await runs.read(request.task, context));
        if (!ended) throw new WorkspaceError("unavailable", "The mention is still running in another process.");
        await report(ended);
      } finally {
        // A failed delivery must release a run waiting for the author to answer.
        stop.abort();
      }
    },
    async answer({ task, ask, allow }, context) {
      await runs.answer(task, ask, allow, context);
    },
  };
}
