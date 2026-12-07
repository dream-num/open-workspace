import type { RunAsk, RunView } from "@open-workspace/copilot-contracts";
import type { AgentRuns } from "@open-workspace/server-core/agent-runs";
import type { PendingChangesPort } from "@open-workspace/server-core/pending-changes";
import { NoTaskModel, type Runs } from "./runs.ts";

/** The queue aborts attempts for "timeout", "lost" or "cancelled". Only the last cancels the underlying task. */
function cancelled(signal?: AbortSignal) {
  return signal?.aborted && (signal.reason?.message === "cancelled" || signal.reason?.name === "AbortError");
}

/** What the asked call would be made with, for its person's page. */
const inputOf = (ask: RunAsk) => ask.input === undefined ? {} : { input: ask.input };

/** A waiting report releases the attempt. Its next delivery follows the same run from its current question or answer. */
export function createMentionRuns(runs: Runs, pendingChanges?: Pick<PendingChangesPort, "checkContentSource">): AgentRuns & Required<Pick<AgentRuns, "answer">> {
  return {
    async start(request, context, report, signal) {
      const cancelRun = async () => {
        await runs.stopTask(request, context);
        await report({ state: "cancelled" });
      };
      if (cancelled(signal)) return cancelRun();
      signal?.throwIfAborted();
      if (pendingChanges) {
        const checked = await pendingChanges.checkContentSource(context, {
          sourceKind: "chat.mention",
          sourceId: request.task,
          text: request.prompt,
          outsideOrg: "confirmChanges" in request && Boolean(request.confirmChanges),
        }).catch(() => ({ allowed: true }));
        if (!checked.allowed) {
          return await report({
            state: "failed",
            reason: "Blocked by ingestion-time prompt-injection detector; clear the flag in Admin before retrying.",
          });
        }
      }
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
          const ended = await runs.taskOutcome(request, context);
          if (ended) return await report(ended);
          if (run.ask) return await report({ state: "waiting_for_input", question: run.ask.question, ask: run.ask.id, ...inputOf(run.ask) });
        }
        await report({ state: "running" });
        for await (const event of runs.follow(request.task, run.resumeAfter ?? 0, context, signal ?? stop.signal)) {
          if (signal?.aborted) break;
          if (event.type === "ask" || event.type === "answered") {
            const current = (await runs.read(request.task, context)).ask;
            if (current) return await report({ state: "waiting_for_input", question: current.question, ask: current.id, ...inputOf(current) });
          }
          if (event.type === "run.finished") break;
        }
        if (cancelled(signal)) return await cancelRun();
        signal?.throwIfAborted();
        // A redelivery on another process sees the stored state; its worker still owns the run.
        const ended = await runs.taskOutcome(request, context);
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
