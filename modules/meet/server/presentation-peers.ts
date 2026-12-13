import { randomUUID } from "node:crypto";
import type { CallPresentation } from "@open-workspace/core/call-presentation";
import type { Bus } from "@open-workspace/server-core/bus";

const channel = "meet.presentation.snapshot";

/** Read the presenter's current view on demand. Never index a reply as an active
 * presentation or use one to grant office access. Nothing survives a missed stop. */
export function presentationPeers(bus: Bus, local: (workspace: string, call: string) => CallPresentation | undefined) {
  const pending = new Map<string, { id: string; result: Promise<CallPresentation | undefined>; finish(value?: CallPresentation): void }>();
  const unsubscribe = bus.subscribe(channel, text => {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (typeof message?.workspace !== "string" || typeof message.call !== "string" || typeof message.id !== "string") return;
    const { workspace, call, id, type, presentation } = message;
    if (type === "read") {
      const value = local(workspace, call);
      if (value) void bus.publish(channel, JSON.stringify({ type: "reply", workspace, call, id, presentation: value })).catch(() => {});
    } else if (type === "reply" && presentation?.file?.id && presentation?.presenter?.participant) {
      const request = pending.get(JSON.stringify([workspace, call]));
      if (request && request.id === id) request.finish(presentation);
    }
  });
  return {
    read(workspace: string, call: string) {
      const key = JSON.stringify([workspace, call]);
      const existing = pending.get(key);
      if (existing) return existing.result;
      const id = randomUUID();
      let resolve: (value?: CallPresentation) => void;
      const promise = new Promise<CallPresentation | undefined>(done => { resolve = done; });
      const finish = (value?: CallPresentation) => {
        if (pending.get(key)?.id !== id) return;
        pending.delete(key);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(finish, 500);
      pending.set(key, { id, finish, result: promise });
      void bus.publish(channel, JSON.stringify({ type: "read", workspace, call, id }))
        .then(sent => { if (!sent) finish(); }, () => finish());
      return promise;
    },
    close() {
      unsubscribe();
      for (const request of pending.values()) request.finish();
    },
  };
}
