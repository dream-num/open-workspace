import { useEffect, useRef } from "react";
import type { ErrorCode } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, typeMatches, type LiveClientMessage, type LiveServerMessage } from "@open-workspace/core/live";
import { sessionEnded } from "./account";
import { serverStatus } from "./server";

/*
 * The live channel in the page (K2; platform/core/src/live.ts): one WebSocket to the workspace server, on which the
 * organization's events the person may read arrive as they are committed. Whoever wants some listens to their types;
 * the channel subscribes to what all of them want, reconnects after a pause that grows with each failure, and on
 * reconnecting asks for what it missed after the last event it received.
 *
 * A listener is also told to reload what it shows (`onReset`) whenever it cannot know it saw everything: once its
 * subscription is in place, since something may have changed between its reading and its listening, and whenever
 * what was missed cannot be sent. A page without a server has no channel; its tabs tell each other through storage.
 */

interface Listener { types: string[]; onEvent(event: EventEnvelope): void; onReset?(reason: string): void; covered: boolean }

export interface LiveChannel {
  /** Calls `onEvent` with each event of these types, and `onReset` when what it shows should be read again. */
  listen(types: string[], onEvent: (event: EventEnvelope) => void, onReset?: (reason: string) => void): () => void;
  /** Closes the channel for good. */
  close(): void;
}

export interface LiveOptions {
  /** Where the channel is: by default the page's own server. */
  url?: string;
  /** Waits before reconnecting, in milliseconds: the first, and the longest. */
  backoff?: { first: number; longest: number };
  /** Told when the server refuses who is calling: their session ended, or they no longer belong. */
  onRefused?(code: ErrorCode, message: string): void;
}

/** How many ids of events received are remembered, to drop one received twice. */
const REMEMBERED = 500;

export function connectLive(options: LiveOptions = {}): LiveChannel {
  const url = options.url ?? `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${LIVE_ROUTE}`;
  const { first, longest } = options.backoff ?? { first: 1000, longest: 30_000 };
  const listeners = new Set<Listener>();
  let socket: WebSocket | undefined;
  let open = false;
  /** The types the server was asked for on this connection. */
  let subscribed = new Set<string>();
  /** The last event received: where a new connection resumes from. */
  let cursor: string | undefined;
  const seen = new Set<string>();
  let failures = 0;
  let timer: number | undefined;
  let closed = false;

  const send = (message: LiveClientMessage) => socket?.send(JSON.stringify(message));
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
    if (added.length) send({ type: "subscribe", types: added, ...(after ? { after } : {}) });
    if (removed.length) send({ type: "unsubscribe", types: removed });
    subscribed = all;
  }

  function connect() {
    window.clearTimeout(timer);
    timer = undefined;
    if (closed || socket || !listeners.size) return;
    const current = new WebSocket(url, LIVE_PROTOCOL);
    socket = current;
    current.onopen = () => {
      open = true;
      failures = 0;
      subscribed = new Set();
      const resuming = cursor;
      sync(resuming);
      // What a listener missed is sent when there is an event to resume after; otherwise it reads again.
      for (const listener of listeners) if (!resuming || !listener.covered) reset(listener, "connected");
    };
    current.onmessage = ({ data }) => {
      let message: LiveServerMessage;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (message.type === "event") {
        const { event } = message;
        if (seen.has(event.id)) return;
        seen.add(event.id);
        if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!);
        cursor = event.id;
        for (const listener of [...listeners]) if (typeMatches(listener.types, event.type)) listener.onEvent(event);
      } else if (message.type === "reset") {
        // Read again from here; there is nothing left to resume after.
        cursor = undefined;
        for (const listener of [...listeners]) reset(listener, message.reason);
      } else if (message.type === "error" && (message.code === "unauthenticated" || message.code === "forbidden")) {
        // Asking again at once would be refused again: the longest pause, and whoever shows the session is told.
        failures = Number.MAX_SAFE_INTEGER;
        options.onRefused?.(message.code, message.message);
      }
      // Anything else is a message of a later version, or a mistake of this client: neither stops the channel.
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = undefined;
      open = false;
      if (closed || !listeners.size) return;
      const pause = Math.min(longest, first * 2 ** Math.min(failures, 16));
      failures++;
      // Spread out, so that clients a restart cut off do not all come back at once.
      timer = window.setTimeout(connect, pause / 2 + Math.random() * pause / 2);
    };
  }

  // Back online, or back in sight, a channel waiting to reconnect does so at once.
  const now = () => { if (timer !== undefined && document.visibilityState === "visible") connect(); };
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", now);

  return {
    listen(types, onEvent, onReset) {
      const listener: Listener = { types, onEvent, onReset, covered: false };
      listeners.add(listener);
      if (open) {
        sync();
        reset(listener, "subscribed");
      } else connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return sync();
        // Nobody listens: the connection goes, and the place to resume from with it.
        cursor = undefined;
        socket?.close(1000);
      };
    },
    close() {
      closed = true;
      window.clearTimeout(timer);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
      socket?.close(1000);
    },
  };
}

let shared: LiveChannel | undefined;

/** The page's one channel, opened when first listened to. */
export function liveChannel() {
  // A session that ended, or a membership that did, shows itself the way the page already says so.
  return shared ??= connectLive({ onRefused: () => sessionEnded() });
}

/**
 * Calls `handler` with each event of these types the person may read, where a workspace server is there, and
 * `onReset` when what the component shows should be read again. The latest functions given are called; a change of
 * the types listens again.
 */
export function useLiveEvents(types: string[], handler: (event: EventEnvelope) => void, onReset?: (reason: string) => void) {
  const current = useRef({ handler, onReset });
  current.current = { handler, onReset };
  const key = types.join(" ");
  useEffect(() => {
    if (!key) return;
    let live = true;
    let stop: (() => void) | undefined;
    void serverStatus().then((status) => {
      if (!live || !status?.ok) return;
      stop = liveChannel().listen(key.split(" "), (event) => current.current.handler(event), (reason) => current.current.onReset?.(reason));
    });
    return () => { live = false; stop?.(); };
  }, [key]);
}
