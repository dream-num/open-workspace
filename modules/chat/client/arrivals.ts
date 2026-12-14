const BUSY_RECEIPT_MS = 650;
export const SUMMARY_CHOICE_MS = 2_000 - BUSY_RECEIPT_MS;

export type HistoryGap = { after: number; before: number };

/** A deep link can be years away from the live tail. Keep both ends without
 * replaying the intervening history through the foreground arrival cursor. */
export async function linkedPage<Message extends { position: number }, Page extends { messages: Message[]; newer: boolean; older: boolean; firstPosition: number }>(
  load: (around?: string) => Promise<Page>, target?: string,
): Promise<Page & { gap?: HistoryGap }> {
  const page = await load(target);
  const last = page.messages.at(-1);
  if (!target || !page.newer || !last) return page;
  const tail = await load();
  // A clear or rejoin between reads invalidates the earlier grant, including its thread root.
  if (tail.firstPosition !== page.firstPosition) return tail;
  const first = tail.messages[0];
  const gap = first && first.position > last.position ? { after: last.position, before: first.position } : undefined;
  const earlier = first ? page.messages.filter(row => row.position < first.position) : page.messages;
  return { ...tail, older: page.older, gap, messages: earlier.concat(tail.messages) };
}

/** A conversation or thread has its own authorized page cursor and read marker. */
export function timelineArrivals<Message extends { id: string; position: number }>(options: {
  list(after: number): Promise<{ messages: Message[]; newer: boolean }>;
  append(messages: Message[]): void;
  advanced?(cursor: number): void;
  mark(message: string): Promise<unknown>;
  canRead(): boolean;
  retry(error: unknown): boolean;
  failed(error: unknown): void;
}) {
  let cursor: number | undefined;
  let dirty = false;
  let fetching = false;
  let closed = false;
  let retryDelay = 0;
  let pageTimer: ReturnType<typeof setTimeout> | undefined;
  let receiptTimer: ReturnType<typeof setTimeout> | undefined;
  let receipt: Message | undefined;
  let acknowledged = 0;
  let marking: Promise<void> | undefined;
  let manual: Promise<void> | undefined;
  let receiptRetry = 0;
  let readingSummary = false;
  let lastArrival = -Infinity;
  let busyUntil = -Infinity;

  function schedulePage() {
    if (!closed && dirty && cursor !== undefined && !fetching && !pageTimer) {
      // Keep the first arrival fast. Under sustained traffic let one page absorb several sends.
      pageTimer = setTimeout(fetchPages, retryDelay || (performance.now() < busyUntil ? 180 : 80));
    }
  }
  async function fetchPages() {
    pageTimer = undefined;
    if (closed || cursor === undefined) return;
    fetching = true;
    try {
      do {
        dirty = false;
        const page = await options.list(cursor);
        if (closed) return;
        const last = page.messages.at(-1);
        if (!last || last.position <= cursor) break;
        cursor = last.position;
        options.advanced?.(cursor);
        const at = performance.now();
        if (at - lastArrival < 500 || page.messages.length > 1) busyUntil = at + 500;
        lastArrival = at;
        options.append(page.messages);
        if (!page.newer) break;
      } while (!closed);
      retryDelay = 0;
    } catch (error) {
      if (closed) return;
      if (options.retry(error)) {
        dirty = true;
        retryDelay = Math.min((retryDelay || 500) * 2, 10_000);
      } else {
        options.failed(error);
      }
    } finally {
      fetching = false;
      schedulePage();
    }
  }

  function scheduleReceipt() {
    if (!closed && !readingSummary && !marking && !manual && !receiptTimer && receipt && receipt.position > acknowledged && options.canRead()) {
      receiptTimer = setTimeout(() => {
        marking = markLatest().finally(() => {
          marking = undefined;
          scheduleReceipt();
        });
      }, receiptRetry || (performance.now() < busyUntil ? BUSY_RECEIPT_MS : 200));
    }
  }
  async function markLatest() {
    receiptTimer = undefined;
    const target = receipt;
    if (closed || !target || !options.canRead()) return;
    try {
      await options.mark(target.id);
      acknowledged = target.position;
      receiptRetry = 0;
    } catch (error) {
      if (!options.retry(error)) {
        if (receipt === target) receipt = undefined;
        return;
      }
      receiptRetry = Math.min((receiptRetry || 500) * 2, 10_000);
    }
  }

  return {
    start(messages: Message[], readPosition = 0) {
      cursor = messages.at(-1)?.position ?? 0;
      options.advanced?.(cursor);
      acknowledged = readPosition;
      schedulePage();
    },
    accept(after: number, message: Message, catchUp?: { after: number; messages: Message[] }) {
      // A gap, an older HTTP page or an outstanding invalidation wins.
      if (closed || fetching || dirty || cursor === undefined || message.position <= after) return false;
      if (cursor === after) {
        options.append([message]);
      } else {
        if (!catchUp || cursor !== catchUp.after || catchUp.messages.at(-1)?.position !== after) return false;
        let prior = cursor;
        for (const entry of catchUp.messages) {
          if (entry.position <= prior) return false;
          prior = entry.position;
        }
        options.append([...catchUp.messages, message]);
      }
      cursor = message.position;
      options.advanced?.(cursor);
      return true;
    },
    changed() {
      dirty = true;
      schedulePage();
    },
    // The offer and its request use the server's unread cursor. Buffer the newest
    // visible row while the reader chooses, without pausing arrivals or a manual rewind.
    readingSummary(active: boolean) {
      readingSummary = active;
      if (active) {
        clearTimeout(receiptTimer);
        receiptTimer = undefined;
      } else {
        scheduleReceipt();
      }
    },
    // An explicit rewind must run after the previous automatic mark. The
    // same rendered rows must not immediately advance the marker again.
    async markUnread(write: () => Promise<void>) {
      if (closed) return;
      clearTimeout(receiptTimer);
      receiptTimer = undefined;
      receiptRetry = 0;
      receipt = undefined;
      const through = cursor ?? 0;
      const previous = manual ?? marking;
      const task = Promise.resolve(previous).then(async () => {
        if (closed) return;
        await write();
        acknowledged = through;
      });
      manual = task.catch(() => {});
      const pending = manual;
      try {
        await task;
      } finally {
        if (manual === pending) {
          manual = undefined;
          scheduleReceipt();
        }
      }
    },
    rendered(last?: Message) {
      // A local send response can arrive ahead of the fetched page. Do not acknowledge that gap.
      if (closed || !options.canRead() || !last || cursor === undefined || last.position > cursor) return;
      if (!receipt || last.position > receipt.position) receipt = last;
      scheduleReceipt();
    },
    stop() {
      closed = true;
      clearTimeout(pageTimer);
      clearTimeout(receiptTimer);
    },
  };
}

/** The final row intersecting a scroller, using the ordered timeline's row bounds. */
export function lastReached<Message>(messages: Message[], viewport: { top: number; bottom: number }, bounds: (message: Message) => { top: number; bottom: number } | undefined) {
  if (viewport.bottom <= viewport.top) return;
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = bounds(messages[middle]);
    if (!row) return;
    if (row.top < viewport.bottom) low = middle + 1;
    else high = middle;
  }
  const last = messages[low - 1];
  const row = last && bounds(last);
  return row && row.bottom > viewport.top ? last : undefined;
}

/** Many reply events can invalidate the same summary while the reader's authorized GET is still pending. */
export function threadSummaries(refresh: (root: string) => Promise<void>) {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  function schedule() {
    if (!stopped && !running && !timer && pending.size) timer = setTimeout(flush, 80);
  }
  async function flush() {
    timer = undefined;
    running = true;
    const roots = [...pending].slice(0, 8);
    for (const root of roots) pending.delete(root);
    try {
      await Promise.allSettled(roots.map(refresh));
    } finally {
      running = false;
      schedule();
    }
  }
  return {
    changed(root: string) { pending.add(root); schedule(); },
    stop() { stopped = true; clearTimeout(timer); pending.clear(); },
  };
}
