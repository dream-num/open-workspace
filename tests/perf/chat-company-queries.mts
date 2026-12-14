import type { TestContext } from "node:test";
import { countPostgresCalls } from "./postgres-calls.mts";

type NativeCounts = typeof import("../../platform/database/src/testing/native-client.mts").transportCounts;
export type QueryTiming = { completed: number; elapsed: number };
type Counter = { read(): number; timing?(): QueryTiming };

/** Count client calls without retaining any arguments or results. A fused
 * native batch or final statement crosses the binding once. */
export function countQueries(context: TestContext, native?: NativeCounts): Counter | undefined {
  if (process.env.CHAT_COMPANY_PG_CALLS !== "1") return;
  if (native) return { read: () => native.statements - 2 * native.atomic - native.projected };
  const counter = countPostgresCalls(true);
  context.after(counter.restore);
  return counter;
}
