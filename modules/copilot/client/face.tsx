import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MountedAvatar } from "open-bot-avatar/dom";
import type { AgentFace, FaceMood, FaceState } from "@open-workspace/copilot-contracts";
import "./face.css";

export type { FaceState } from "@open-workspace/copilot-contracts";

/*
 * The agent's face (WSA-001; decisions 0061 and 0060), behind one small interface: the face's definition and the seed it
 * was first picked from, the state the agent is in and its mood, its size, and whether it may move. Open Bot Avatar
 * draws and moves it, and this file is the only way the page reaches the package (decision 0061, point 6). This file is
 * in the first script, so the package is loaded by `import()` only: the still twin first (`face-still.ts`), then, where
 * the face may move, the living one (`face-live.ts`), which takes the still's place once it has loaded. With less
 * motion asked of the system, for a suspended agent and where the caller asks, the still stays.
 */

export interface FaceProps {
  face: AgentFace;
  /** The agent's id, which its first face was picked from. */
  seed: string;
  state?: FaceState;
  mood?: FaceMood;
  size?: number;
  /** Shown still: where nothing may move, or for a suspended agent. Less motion asked of the system is honored too. */
  still?: boolean;
  /** What a screen reader says: the agent's label. */
  label: string;
}

type StillEngine = typeof import("./face-still");
type LiveEngine = typeof import("./face-live");
// Loaded once for the page, shared by every face on it.
let stillEngine: StillEngine | undefined;
let liveEngine: LiveEngine | undefined;
let stillLoading: Promise<StillEngine> | undefined;
let liveLoading: Promise<LiveEngine> | undefined;
const loadStill = () => stillLoading ??= import("./face-still").then((engine) => (stillEngine = engine));
const loadLive = () => liveLoading ??= import("./face-live").then((engine) => (liveEngine = engine));

const LESS_MOTION = "(prefers-reduced-motion: reduce)";
const lessMotion = () => typeof matchMedia === "function" && matchMedia(LESS_MOTION).matches;
function onMotionChange(changed: () => void) {
  if (typeof matchMedia !== "function") return () => undefined;
  const query = matchMedia(LESS_MOTION);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

export function AgentFaceView({ face, seed, state = "idle", mood = "neutral", size = 40, still = false, label }: FaceProps) {
  const reduced = useSyncExternalStore(onMotionChange, lessMotion, () => false);
  const isStill = still || reduced;
  const [engines, setEngines] = useState({ still: stillEngine, live: liveEngine });
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let gone = false;
    if (!engines.still) void loadStill().then((engine) => { if (!gone) setEngines((now) => ({ ...now, still: engine })); }, () => undefined);
    if (!isStill && !engines.live) void loadLive().then((engine) => { if (!gone) setEngines((now) => ({ ...now, live: engine })); }, () => undefined);
    return () => { gone = true; };
  }, [isStill]);

  const live = !isStill && !failed && engines.live ? engines.live : undefined;
  const host = useRef<HTMLSpanElement>(null);
  const mounted = useRef<MountedAvatar | null>(null);
  // The latest face, state and mood, for the mount, which runs only when the living face comes or goes.
  const latest = useRef({ face, state, mood });
  latest.current = { face, state, mood };
  useEffect(() => {
    if (!live || !host.current) return;
    try {
      mounted.current = live.mountFace(host.current, latest.current.face, latest.current.state, latest.current.mood);
    } catch {
      setFailed(true);
      return;
    }
    return () => { mounted.current?.destroy(); mounted.current = null; };
  }, [live]);
  useEffect(() => {
    try { if (live) mounted.current?.update(live.optionsOf(face, state, mood)); } catch { setFailed(true); }
  }, [live, face.shape, face.color, face.eyes, state, mood]);

  const svg = !live && engines.still ? engines.still.drawStill(face, state, mood) : "";
  return <span className="cp-face" role="img" aria-label={label} style={{ width: size, height: size }}
    data-shape={face.shape} data-state={state} data-mood={mood} data-still={isStill || undefined} data-seed={seed}>
    {live
      ? <span ref={host} key="live" className="cp-face-live" aria-hidden="true"/>
      : <span key="still" className="cp-face-still" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }}/>}
  </span>;
}
