import { useEffect, useRef } from "react";
import type { EventEnvelope } from "@open-workspace/core/event";
import { sessionEnded } from "./account";
import type { LiveChannel } from "./live/channel";
import { serverStatus } from "./server";

/*
 * The live channel for apps (K2): `useLiveEvents` in a component, or `liveChannel()` outside one. The connection
 * itself (live/channel.ts) loads with the first listener, and only where a workspace server is there.
 */

export type { LiveChannel, LiveOptions } from "./live/channel";

let shared: Promise<LiveChannel> | undefined;

/** The page's one channel, opened when first listened to. */
export function liveChannel() {
  // A session that ended, or a membership that did, shows itself the way the page already says so.
  return shared ??= import("./live/channel").then(({ connectLive }) => connectLive({ onRefused: () => sessionEnded() }));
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
    void serverStatus().then(async (status) => {
      if (!status?.ok) return;
      const channel = await liveChannel();
      if (live) stop = channel.listen(key.split(" "), (event) => current.current.handler(event), (reason) => current.current.onReset?.(reason));
    });
    return () => { live = false; stop?.(); };
  }, [key]);
}
