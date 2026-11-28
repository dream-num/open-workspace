import { useEffect, useReducer, useState } from "react";
import type { ProcessingState } from "@open-workspace/core/call-artifacts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { errorText } from "@open-workspace/client-core/shell";

/** Read an already requested artifact. Stop polling as soon as it finishes or access changes. */
export function useRecordingResult<T extends { state: ProcessingState }>(capability: string, key: string, id: string | undefined) {
  const [generation, refresh] = useReducer(value => value + 1, 0);
  const [result, setResult] = useState<T>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    if (!id) return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await callCapability<T>(capability, { [key]: id });
        if (!live) return;
        setProblem(undefined); setResult(next);
        if (next.state === "queued" || next.state === "running") timer = setTimeout(() => void read(), 1000);
      } catch (error) { if (live) { setResult(undefined); setProblem(errorText(error)); } }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [capability, key, id, generation]);
  return { result, problem, refresh };
}
