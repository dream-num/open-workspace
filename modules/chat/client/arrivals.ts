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
      receiptTimer = setTimeout(markLatest, 200);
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
    } catch {
      // Retry on the next focus or arrival, without spinning on lost access or a disconnected server.
      return;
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
      if (!last || cursor === undefined || last.position > cursor) return;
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
