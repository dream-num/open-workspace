/** A conversation or thread has its own authorized page cursor and read marker. */
export function timelineArrivals<Message extends { id: string; position: number }>(options: {
  list(after: number): Promise<{ messages: Message[]; newer: boolean }>;
  append(messages: Message[]): void;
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
  let marking = false;
  let receiptRetry = 0;

  function schedulePage() {
    if (!closed && dirty && cursor !== undefined && !fetching && !pageTimer) {
      pageTimer = setTimeout(fetchPages, retryDelay || 80);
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
    if (!closed && !marking && !receiptTimer && receipt && receipt.position > acknowledged && options.canRead()) {
      receiptTimer = setTimeout(markLatest, receiptRetry || 200);
    }
  }
  async function markLatest() {
    receiptTimer = undefined;
    const target = receipt;
    if (closed || !target || !options.canRead()) return;
    marking = true;
    try {
      await options.mark(target.id);
      acknowledged = target.position;
      receiptRetry = 0;
    } catch (error) {
      if (!options.retry(error)) return;
      receiptRetry = Math.min((receiptRetry || 500) * 2, 10_000);
    } finally {
      marking = false;
    }
    scheduleReceipt();
  }

  return {
    start(messages: Message[], readPosition = 0) {
      cursor = messages.at(-1)?.position ?? 0;
      acknowledged = readPosition;
      schedulePage();
    },
    changed() {
      dirty = true;
      schedulePage();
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
