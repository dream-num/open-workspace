import { useEffect, useRef } from "react";
import type { EventEnvelope } from "@open-workspace/core/event";
import { session, sessionEnded, sessionScope, useSession } from "./account.ts";
import type { LiveChannel } from "./live/channel.ts";

/*
 * The live channel for apps (K2): `useLiveEvents` in a component, or `liveChannel()` outside one. The connection
 * itself (live/channel.ts) loads with the first listener, and only where a workspace server is there.
 */

export type { LiveChannel, LiveOptions } from "./live/channel.ts";

let shared: { scope: string | undefined; channel: Promise<LiveChannel> } | undefined;

function channelFor(scope: string | undefined, workspace: string | undefined) {
  if (shared && shared.scope === scope) return shared.channel;
  const previous = shared?.channel;
  const channel: Promise<LiveChannel> = import("./live/channel.ts").then(({ connectLive }) => {
    const refresh = async () => {
      const who = await sessionEnded();
      if (!who) return false;
      const matches = sessionScope(who) === scope;
      if (!matches && shared?.channel === channel) {
        shared = undefined;
        connected.close();
      }
      return matches;
    };
    const connected = connectLive({ workspace, onRefused: () => void refresh(), onReset: refresh });
    if (shared?.channel !== channel) connected.close();
    return connected;
  }).catch((error: unknown) => {
    if (shared?.channel === channel) shared = undefined;
    throw error;
  });
  shared = { scope, channel };
  void previous?.then((old) => old.close(), () => {});
  return channel;
}

/** The page's one channel, opened when first listened to. */
export function liveChannel() {
  return session().then((who) => channelFor(sessionScope(who), who?.principal?.workspace?.id));
}

/**
 * Calls `handler` with each event of these types the person may read, where a workspace server is there, and
 * `onReset` when what the component shows should be read again. The latest functions given are called; a change of
 * the types listens again.
 */
export function useLiveEvents(types: string[], handler: (event: EventEnvelope, view?: unknown) => void, onReset?: (reason: string) => void) {
  const current = useRef({ handler, onReset });
  current.current = { handler, onReset };
  const key = types.join(" ");
  const who = useSession();
  const scope = sessionScope(who);
  const workspace = who?.principal?.workspace?.id;
  useEffect(() => {
    if (!key || !scope) return;
    let live = true;
    let stop: (() => void) | undefined;
    void channelFor(scope, workspace).then((channel) => {
      if (live) stop = channel.listen(key.split(" "), (event, view) => current.current.handler(event, view), (reason) => current.current.onReset?.(reason));
    }).catch(() => {});
    return () => { live = false; stop?.(); };
  }, [key, scope, workspace]);
}
