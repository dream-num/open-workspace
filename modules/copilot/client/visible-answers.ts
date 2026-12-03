/** Keep only selected answers visible in this conversation. One remote verification can run at a time. */
export function visibleAnswers<T>(port: {
  readable(id: string): boolean;
  read(id: string): Promise<T>;
  show(id: string, value: T, speak: boolean): void;
  hide(id: string): void;
}) {
  const visible = new Map<string, number>();
  const pending = new Set<string>(), announce = new Set<string>();
  let checking: { id: string; valid: boolean } | undefined;
  let draining: Promise<void> | undefined;

  async function drain() {
    for (const id of pending) {
      pending.delete(id);
      if (!visible.has(id) || !port.readable(id)) continue;
      const check = { id, valid: true };
      checking = check;
      try {
        const answer = await port.read(id);
        if (check.valid && visible.has(id) && port.readable(id)) port.show(id, answer, announce.delete(id));
      } catch {
        if (check.valid) { announce.delete(id); port.hide(id); }
      } finally { checking = undefined; }
    }
  }
  function schedule(id: string) {
    if (!visible.has(id) || !port.readable(id) || (checking?.id === id && checking.valid)) return;
    pending.add(id);
    draining ??= Promise.resolve().then(drain).finally(() => {
      draining = undefined;
      // A new turn can enter the viewport as the last result is displayed.
      const next = pending.values().next().value;
      if (next !== undefined) schedule(next);
    });
  }
  function hide(id: string, forgetAnnouncement: boolean) {
    if (checking?.id === id) checking.valid = false;
    pending.delete(id);
    if (forgetAnnouncement) announce.delete(id);
    port.hide(id);
  }
  function watch(id: string) {
    const count = visible.get(id) ?? 0;
    visible.set(id, count + 1);
    if (!count) schedule(id);
    return () => {
      const count = visible.get(id) ?? 0;
      if (count > 1) visible.set(id, count - 1);
      else { visible.delete(id); hide(id, true); }
    };
  }
  function refresh(reason: "check" | "invalidate" | "hidden") {
    if (reason === "check" && draining) return draining;
    for (const id of visible.keys()) {
      if (reason !== "check") hide(id, reason === "hidden");
      if (reason !== "hidden") schedule(id);
    }
    return draining;
  }
  function finished(id: string) {
    if (visible.has(id)) { announce.add(id); schedule(id); }
  }
  return { watch, finished, refresh };
}
