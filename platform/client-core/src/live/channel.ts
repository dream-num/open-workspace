import type { ErrorCode } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_IDLE_MS, LIVE_REPLY_MS, LIVE_LIMITS, LIVE_PING_SECONDS, LIVE_PROTOCOL, LIVE_ROUTE, LIVE_TYPE_PATTERN, typeMatches, type LiveClientMessage, type LiveFocus, type LiveServerMessage } from "@open-workspace/core/live";

/*
 * The live channel in the page (K2; platform/core/src/live.ts): one WebSocket to the workspace server, on which the
 * organization's events the person may read arrive as they are committed. Whoever wants some listens to their types;
 * the channel subscribes to what all of them want, reconnects after a pause that grows with each failure, and on
 * reconnecting asks for what it missed after the last event it received.
 *
 * A listener is also told to reload what it shows (`onReset`) whenever it cannot know it saw everything: once its
 * subscription is in place, since something may have changed between its reading and its listening, and whenever
 * what was missed cannot be sent. A page without a server has no channel; its tabs tell each other through storage.
 * The page loads this when it first listens (live.ts), so the first script stays small.
 */

interface Listener { types: string[]; onEvent(event: EventEnvelope, view?: unknown): void; onReset?(reason: string): void; covered: boolean }

export interface LiveChannel {
  /** Calls `onEvent` with each event of these types, and `onReset` when what it shows should be read again. */
  listen(types: string[], onEvent: (event: EventEnvelope, view?: unknown) => void, onReset?: (reason: string) => void): () => void;
  /** The foremost reader may request an optional per-device view. */
  focus(view: LiveFocus): () => void;
  /** Closes the channel for good. */
  close(): void;
}

export interface LiveOptions {
  /** Where the channel is: by default the page's own server. */
  url?: string;
  /** The workspace whose events this page is listening to. */
  workspace?: string;
  /** Waits before reconnecting, in milliseconds: the first, and the longest. */
  backoff?: { first: number; longest: number };
  /** Told when the server refuses who is calling: their session ended, or they no longer belong. */
  onRefused?(code: ErrorCode, message: string): void;
  /** Confirms that the page still works in this workspace before readers reload after a new subscription or reset. */
  onReset?(): boolean | Promise<boolean>;
}

/** How many ids of events received are remembered, to drop one received twice. */
const REMEMBERED = 500;

export function connectLive(options: LiveOptions = {}): LiveChannel {
  const url = options.url ?? `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${LIVE_ROUTE}`;
  const { first, longest } = options.backoff ?? { first: 1000, longest: 30_000 };
  const listeners = new Set<Listener>();
  let focus: LiveFocus | undefined;
  let socket: WebSocket | undefined;
  let open = false;
  let retiring = false;
  /** The types the server was asked for on this connection. */
  let subscribed = new Set<string>();
  /** The last event received: where a new connection resumes from. */
  let cursor: string | undefined;
  const seen = new Set<string>();
  let failures = 0;
  let timer: number | undefined;
  let watchdog: number | undefined;
  let closed = false;

  const send = (message: LiveClientMessage) => {
    // Avoid sending while the browser is tearing down the socket on navigation or server drop (CLOSING/CLOSED).
    if (!socket || (typeof socket.readyState === "number" && socket.readyState !== (WebSocket.OPEN ?? 1))) return;
    socket.send(JSON.stringify(message));
  };
  const wanted = () => new Set([...listeners].flatMap((listener) => listener.types));
  const reset = (listener: Listener, reason: string) => {
    listener.covered = true;
    listener.onReset?.(reason);
  };

  /** Asks the server for what the listeners want and it was not asked for, and lets go of the rest. */
  function sync(after?: string) {
    if (!open) return;
    const all = wanted();
    const added = [...all].filter((type) => !subscribed.has(type));
    const removed = [...subscribed].filter((type) => !all.has(type));
    if (removed.length) send({ type: "unsubscribe", types: removed });
    if (added.length) send({ type: "subscribe", types: added, ...(after ? { after } : {}) });
    subscribed = all;
  }

  function scheduleReconnect() {
    if (closed || !listeners.size) return;
    const pause = Math.min(longest, first * 2 ** Math.min(failures, 16));
    failures++;
    // Spread out, so that clients a restart cut off do not all come back at once.
    timer = window.setTimeout(connect, pause / 2 + Math.random() * pause / 2);
  }

  function connect() {
    if (closed || socket || !listeners.size) return;
    window.clearTimeout(timer);
    timer = undefined;
    let current: WebSocket;
    try { current = new WebSocket(url, LIVE_PROTOCOL); } catch { scheduleReconnect(); return; }
    socket = current;
    let openedAt: number | undefined;
    let refused = false;
    let lastReset: number | undefined;
    let reloadTimer: number | undefined;
    const active = () => !closed && socket === current && !retiring;
    let sequence = 0;
    let pending: number | undefined;
    let lastFrame = Date.now();
    const idle = LIVE_IDLE_MS + Math.floor(Math.random() * 2000);
    // A browser can still report OPEN long after the other end lost the
    // connection. A transport ping is invisible here. Probe only a quiet
    // channel and retire it without waiting for an onclose that may never run.
    function check() {
      if (!active()) return;
      const remaining = lastFrame + idle - Date.now();
      if (pending === undefined && remaining > 0) {
        watchdog = window.setTimeout(check, remaining);
        return;
      }
      if (pending !== undefined) return lost();
      pending = ++sequence;
      watchdog = window.setTimeout(check, LIVE_REPLY_MS);
      try { send({ type: "ping", sequence }); }
      catch { lost(); }
    }
    function lost() {
      if (!active()) return;
      disconnected();
      // Late callbacks must not detach the replacement or move its cursor.
      current.close();
    }
    const refresh = (affected: Listener[], reason: string) => {
      const notify = () => {
        if (!active()) return;
        for (const listener of affected) if (listeners.has(listener)) reset(listener, reason);
      };
      const currentScope = options.onReset?.();
      if (currentScope === undefined) notify();
      else void Promise.resolve(currentScope).then((agrees) => {
        if (agrees) notify();
        else lastReset = undefined;
      }, () => { lastReset = undefined; });
    };
    // Overload can produce the same gap on thousands of open sockets. Refresh the
    // first gap immediately, then combine repeated requests without postponing forever.
    function reload(reason: string) {
      if (reloadTimer !== undefined) return;
      const now = Date.now();
      if (lastReset === undefined || now - lastReset >= longest) {
        lastReset = now;
        refresh([...listeners], reason);
        return;
      }
      reloadTimer = window.setTimeout(() => {
        reloadTimer = undefined;
        if (!active()) return;
        lastReset = Date.now();
        refresh([...listeners], reason);
      }, longest / 2 + Math.random() * longest / 2);
    }
    current.onopen = () => {
      if (!active()) return;
      open = true;
      openedAt = Date.now();
      lastFrame = openedAt;
      watchdog = window.setTimeout(check, idle);
      subscribed = new Set();
      const resuming = cursor;
      sync(resuming);
      if (focus) send({ type: "focus", view: focus });
      // What a listener missed is sent when there is an event to resume after; otherwise it reads again.
      const affected = [...listeners].filter((listener) => !resuming || !listener.covered);
      if (affected.length) refresh(affected, "connected");
    };
    current.onmessage = ({ data }) => {
      if (!active() || !open || typeof data !== "string") return;
      let message: LiveServerMessage;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.type === "pong" && message.sequence !== pending) return;
      // A real event or reset also proves the inbound path is alive. An
      // older server can answer a probe with invalid_input during an upgrade.
      lastFrame = Date.now();
      pending = undefined;
      if (message.type === "event") {
        const { event } = message;
        if (event?.specversion !== "1.0" || typeof event.id !== "string" || !event.id || typeof event.type !== "string" ||
          typeof event.workspace !== "string" || (options.workspace !== undefined && options.workspace !== event.workspace)) return;
        if (seen.has(event.id)) return;
        failures = 0;
        seen.add(event.id);
        if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!);
        cursor = event.id;
        for (const listener of [...listeners]) if (typeMatches(listener.types, event.type)) listener.onEvent(event, focus && focus.type === event.type && focus.subject === event.subject ? message.view : undefined);
      } else if (message.type === "reset" && typeof message.reason === "string") {
        // Read again from here; there is nothing left to resume after.
        cursor = undefined;
        seen.clear();
        reload(message.reason);
      } else if (message.type === "error" && (message.code === "unauthenticated" || message.code === "forbidden")) {
        // Asking again at once would be refused again: the longest pause, and whoever shows the session is told.
        failures = Number.MAX_SAFE_INTEGER;
        cursor = undefined;
        seen.clear();
        refused = true;
        options.onRefused?.(message.code, message.message);
      }
      // Anything else is a message of a later version, or a mistake of this client: neither stops the channel.
    };
    function disconnected(event?: CloseEvent) {
      if (reloadTimer !== undefined) {
        window.clearTimeout(reloadTimer);
        // A later event may have advanced the cursor across the gap. Force a fresh
        // read on the next connection if this one closed before its scheduled reload.
        if (socket === current) cursor = undefined;
      }
      if (socket !== current) return;
      window.clearTimeout(watchdog);
      socket = undefined;
      open = false;
      if (retiring) {
        retiring = false;
        return connect();
      }
      // A healthy connection can still be evicted by overload. Spread those reconnects
      // across the longest backoff window, even if an event arrived just before closing.
      if (event?.code === 1013) failures = Number.MAX_SAFE_INTEGER;
      else if (!refused && openedAt !== undefined && Date.now() - openedAt >= LIVE_PING_SECONDS * 1000) failures = 0;
      scheduleReconnect();
    }
    current.onclose = disconnected;
    current.onerror = () => { if (open) lost(); };
  }

  // Back online, or back in sight, a channel waiting to reconnect does so at once.
  const now = () => { if (timer !== undefined && document.visibilityState === "visible") connect(); };
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", now);

  return {
    focus(view) {
      focus = view;
      if (open) send({ type: "focus", view });
      return () => {
        if (focus !== view) return;
        focus = undefined;
        if (open) send({ type: "focus", view: null });
      };
    },
    listen(types, onEvent, onReset) {
      if (closed) return () => {};
      const requested = [...new Set(types)];
      if (!requested.length || requested.some((type) => !LIVE_TYPE_PATTERN.test(type)) ||
        new Set([...wanted(), ...requested]).size > LIVE_LIMITS.types) {
        throw new Error("The live event types are invalid or exceed the subscription limit.");
      }
      const listener: Listener = { types: requested, onEvent, onReset, covered: false };
      listeners.add(listener);
      if (open) {
        sync();
        reset(listener, "subscribed");
      } else if (timer === undefined) connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return sync();
        // Nobody listens: the connection goes, and the place to resume from with it.
        cursor = undefined;
        seen.clear();
        failures = 0;
        open = false;
        window.clearTimeout(timer);
        timer = undefined;
        window.clearTimeout(watchdog);
        if (socket && !retiring) { retiring = true; socket.close(1000); }
      };
    },
    close() {
      closed = true;
      window.clearTimeout(watchdog);
      listeners.clear();
      window.clearTimeout(timer);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
      socket?.close(1000);
    },
  };
}
