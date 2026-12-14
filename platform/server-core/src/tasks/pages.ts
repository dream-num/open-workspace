/** Collect independent internal operations only until their page starts. No
 * result, successful or failed, is ever shared with a later page. */
export function collectPage<Input, Result>(limit: number, execute: (scope: string, items: Input[]) => Promise<Result[]>) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("A page needs a positive integer limit.");
  type Entry = { input: Input; resolve: (value: Result) => void; reject: (error: unknown) => void };
  const pending = new Map<string, Entry[]>();
  // A page that would wait on the previous page's database lock can
  // collect arrivals without occupying another connection.
  async function drain(scope: string, waiting: Entry[]) {
    while (waiting.length) {
      const page = waiting.splice(0, limit);
      try {
        const values = await execute(scope, page.map(entry => entry.input));
        if (values.length !== page.length) throw new Error("A task page did not return one result per entry.");
        page.forEach((entry, i) => entry.resolve(values[i]));
      } catch (error) {
        for (const entry of page) entry.reject(error);
      }
    }
    pending.delete(scope);
  }
  return (scope: string, input: Input) => new Promise<Result>((resolve, reject) => {
    const waiting = pending.get(scope);
    if (waiting) {
      waiting.push({ input, resolve, reject });
      return;
    }
    const first = [{ input, resolve, reject }];
    pending.set(scope, first);
    setImmediate(() => void drain(scope, first));
  });
}
