import { useEffect, useReducer, useState } from "react";
import type { ProcessingState } from "@open-workspace/core/call-artifacts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { errorText } from "@open-workspace/client-core/shell";

/** Read an already requested artifact. Stop polling as soon as it finishes or access changes. */
export function useRecordingResult<T extends { state: ProcessingState }>(capability: string, key: string, id: string | undefined, revision?: number) {
  const [generation, refresh] = useReducer(value => value + 1, 0);
  const [response, setResponse] = useState<{ id: string; revision?: number; result?: T; problem?: string }>();
  useEffect(() => {
    if (!id) return;
    const resource = id;
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await callCapability<T>(capability, { [key]: resource, ...(revision !== undefined && { revision }) });
        if (!live) return;
        setResponse({ id: resource, revision, result: next });
        if (next.state === "queued" || next.state === "running") timer = setTimeout(() => void read(), 1000);
      } catch (error) { if (live) setResponse({ id: resource, revision, problem: errorText(error) }); }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [capability, key, id, revision, generation]);
  const current = response?.id === id && response?.revision === revision ? response : undefined;
  return { result: current?.result, problem: current?.problem, refresh };
}
