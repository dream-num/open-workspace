/*
 * Whether this person is in a call, in this tab or another of the same browser. A person's own screen recording is
 * not offered while they are in a call (CHAT-168): recording a meeting is the meeting's recording, which tells
 * everyone. The call says so here when it is joined and left, and tabs tell each other over a BroadcastChannel; a
 * tab that closes without saying goodbye is forgotten when its last word is older than three of its heartbeats.
 */

const CHANNEL = "open-workspace:call-presence", BEAT = 5_000, FORGET = 3 * BEAT;

interface Word { tab: string; in: boolean }

const tab = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random());
const others = new Map<string, number>();
const listeners = new Set<() => void>();
let own = false, channel: BroadcastChannel | undefined, beat: ReturnType<typeof setInterval> | undefined;

const tell = () => { for (const listener of listeners) listener(); };

function open(): BroadcastChannel | undefined {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Word | { ask: true }>) => {
    const word = event.data;
    if ("ask" in word) { if (own) channel?.postMessage({ tab, in: true } satisfies Word); return; }
    const before = inCall();
    if (word.in) others.set(word.tab, Date.now()); else others.delete(word.tab);
    if (before !== inCall()) tell();
  };
  channel.postMessage({ ask: true });
  return channel;
}

/** A call tells that this tab joined or left it. */
export function setInCall(value: boolean) {
  if (own === value) return;
  own = value;
  const way = open();
  way?.postMessage({ tab, in: value } satisfies Word);
  clearInterval(beat);
  beat = value ? setInterval(() => way?.postMessage({ tab, in: true } satisfies Word), BEAT) : undefined;
  tell();
}

export function inCall(): boolean {
  const now = Date.now();
  for (const [other, heard] of others) if (now - heard > FORGET) others.delete(other);
  return own || others.size > 0;
}

/** Calls `listener` when the answer of `inCall` may have changed. Returns how to stop. */
export function watchInCall(listener: () => void): () => void {
  open();
  listeners.add(listener);
  // A tab that went away silently is noticed at the next look.
  const look = setInterval(listener, FORGET);
  return () => { listeners.delete(listener); clearInterval(look); };
}
