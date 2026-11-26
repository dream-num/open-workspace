import type { RunView } from "@open-workspace/copilot-contracts";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import { NoTaskModel, type Runs } from "./runs.ts";

function terminal(run: RunView): AgentRunUpdate | undefined {
  if (run.state === "done") return { state: "completed", answer: run.answer };
  if (run.state === "failed") return { state: "failed", reason: run.error ?? "The agent stopped before it answered." };
  if (run.state === "cancelled") return { state: "cancelled" };
}

/** The queue aborts attempts for "timeout", "lost" or "cancelled". Only the last cancels the underlying task. */
function cancelled(signal?: AbortSignal) {
  return signal?.aborted && (signal.reason?.message === "cancelled" || signal.reason?.name === "AbortError");
}

/** A waiting report releases the attempt. Its next delivery follows the same run from its current question or answer. */
export function createMentionRuns(runs: Runs): AgentRuns {
  return {
    async start(request, context, report, signal) {
      const cancelRun = async () => {
        await runs.stopTask(request, context);
        await report({ state: "cancelled" });
      };
      if (cancelled(signal)) return cancelRun();
      signal?.throwIfAborted();
      const stop = new AbortController();
      const stopIfCancelled = () => { if (cancelled(signal)) stop.abort(); };
      signal?.addEventListener("abort", stopIfCancelled, { once: true });
      try {
        let run: RunView & { resumeAfter?: number };
        try {
          run = await runs.start({ prompt: request.prompt }, { ...context, taskId: request.task }, request, stop.signal);
        } catch (error) {
          if (cancelled(signal)) return await cancelRun();
          signal?.throwIfAborted();
          if (error instanceof NoTaskModel) return { reason: "no_model" };
          return await report({ state: "failed", reason: error instanceof Error ? error.message : String(error) });
        }
        if (cancelled(signal)) return await cancelRun();
        signal?.throwIfAborted();
        if (run.resumeAfter !== undefined) {
          const ended = terminal(run);
          if (ended) return await report(ended);
          if (run.ask) return await report({ state: "waiting_for_input", question: run.ask.question, ask: run.ask.id });
        }
        await report({ state: "running" });
        for await (const event of runs.follow(request.task, run.resumeAfter ?? 0, context, signal ?? stop.signal)) {
          if (signal?.aborted) break;
          if (event.type === "ask" || event.type === "answered") {
            const current = (await runs.read(request.task, context)).ask;
            if (current) return await report({ state: "waiting_for_input", question: current.question, ask: current.id });
          }
          if (event.type === "run.finished") break;
        }
        if (cancelled(signal)) return await cancelRun();
        signal?.throwIfAborted();
        // A redelivery on another process sees the stored state; its worker still owns the run.
        const ended = terminal(await runs.read(request.task, context));
        if (ended) await report(ended);
      } finally {
        signal?.removeEventListener("abort", stopIfCancelled);
      }
    },
    async answer({ task, ask, allow }, context) {
      await runs.answer(task, ask, allow, context);
    },
  };
}
