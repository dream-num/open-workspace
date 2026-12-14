import assert from "node:assert/strict";
import { timelineArrivals } from "../../modules/chat/client/arrivals.ts";

type Body = { id: string; position: number; text: string; conversation: string };
type View = { catchUp?: { after: number; messages: Body[] }; after: number; message: Body; activity: { id: string; last?: { id: string } } };
type Receipt = { moved: boolean };
type Pending = { body(message: Body): void; resolve(receipt: Receipt): void; reject(error: unknown): void };

/**
 * A foreground timeline uses the page's actual fetch and read scheduler.
 * Keep every expected id, including messages fetched ahead of their event.
 * A single mark can cover several rendered messages in the same timeline.
 */
export function focusedReader(options: {
  conversation: string;
  initial?: number;
  page(after: number): Promise<{ messages: Body[]; newer: boolean }>;
  activity(): Promise<{ id: string }[]>;
  mark(id: string): Promise<Receipt>;
  focus?(after: number): void;
}) {
  const messages = new Map<string, Body>();
  const pending = new Map<string, Pending>();
  let through = options.initial ?? 0;
  let failed: unknown;
  let accepted = 0;
  let activity: Promise<void> | undefined;
  function fail(error: unknown) {
    failed = error;
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  }
  function render(message: Body) {
    const task = pending.get(message.id);
    if (!task) return;
    task.body(message);
    if (message.position <= through) {
      pending.delete(message.id);
      task.resolve({ moved: false });
    } else stream.rendered(message);
  }
  const stream = timelineArrivals<Body>({
    list: options.page, retry: () => false, failed: fail, canRead: () => true,
    append(batch) {
      for (const message of batch) {
        assert.equal(message.conversation, options.conversation);
        messages.set(message.id, message);
        // The page updates its cursor before React renders.
        queueMicrotask(() => { try { render(message); } catch (error) { fail(error); } });
      }
    },
    async mark(id) {
      const receipt = await options.mark(id);
      through = messages.get(id)!.position;
      for (const [key, task] of pending) {
        const item = messages.get(key);
        if (item && item.position <= through) {
          pending.delete(key);
          task.resolve({ moved: key === id && receipt.moved });
        }
      }
    },
  });
  stream.start(through ? [{ id: "checkpoint", conversation: options.conversation, position: through, text: "" }] : [], through);
  return {
    focus() { options.focus?.(through); },
    async receive(id: string, text: string, detail: unknown, shown: () => void) {
      if (failed) throw failed;
      const view = detail as View | undefined;
      if (view) {
        assert.equal(view.message.id, id);
        assert.equal(view.message.conversation, options.conversation);
        assert.equal(view.activity.id, options.conversation);
        assert.equal(view.activity.last?.id, id);
      }
      const wait = new Promise<Receipt>((resolve, reject) => pending.set(id, { resolve, reject, body(message) {
        assert.equal(message.text, text);
        shown();
      } }));
      const seen = messages.get(id);
      if (seen) render(seen);
      else if (view && stream.accept(view.after, view.message, view.catchUp)) accepted++;
      else stream.changed();
      if (!view && !activity) {
        activity = options.activity().then(rows => { assert.equal(rows[0]?.id, options.conversation); })
          .finally(() => { activity = undefined; });
      }
      const [receipt] = await Promise.all([wait, activity]);
      return receipt;
    },
    accepted: () => accepted,
    stop() { stream.stop(); },
  };
}
