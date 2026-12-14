import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MountedAvatar } from "open-bot-avatar/dom";
import { agentArtworkSrc } from "@open-workspace/core/agent-face";
import type { AgentFace, FaceMood, FaceState } from "@open-workspace/copilot-contracts";
import { facePresentation } from "./face-ribbons";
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
  /** Keep an idle menu mark on its cached picture until the pointer moves over it. */
  menu?: boolean;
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

export function AgentFaceView({ face, seed, state = "idle", mood = "neutral", size = 40, still = false, menu = false, label }: FaceProps) {
  const reduced = useSyncExternalStore(onMotionChange, lessMotion, () => false);
  const [engines, setEngines] = useState({ still: stillEngine, live: liveEngine });
  const [failed, setFailed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [failedImage, setFailedImage] = useState<string>();
  const restingMenu = menu && (state === "idle" || state === "done");
  const isStill = still || reduced || (restingMenu && !hovered);
  const src = restingMenu ? agentArtworkSrc(face, "idle") : undefined;
  const picture = src !== failedImage ? src : undefined;
  useEffect(() => {
    let gone = false;
    if (!picture && !engines.still) void loadStill().then((engine) => { if (!gone) setEngines((now) => ({ ...now, still: engine })); }, () => undefined);
    if (!isStill && !engines.live) void loadLive().then((engine) => { if (!gone) setEngines((now) => ({ ...now, live: engine })); }, () => undefined);
    return () => { gone = true; };
  }, [isStill, picture]);

  useEffect(() => {
    if (!restingMenu || !hovered) return;
    const pause = () => setHovered(false);
    document.addEventListener("scroll", pause, true);
    return () => {
      document.removeEventListener("scroll", pause, true);
      // Activity preserves the launcher between openings, including its React state.
      pause();
    };
  }, [restingMenu, hovered]);

  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const control = root.current?.closest("a, button");
    if (!control) return;
    const onFocus = () => {
      try { setFocused(control.matches(":focus-visible")); } catch { setFocused(true); }
    };
    const onBlur = () => setFocused(false);
    control.addEventListener("focus", onFocus);
    control.addEventListener("blur", onBlur);
    return () => {
      control.removeEventListener("focus", onFocus);
      control.removeEventListener("blur", onBlur);
    };
  }, []);

  const { drawnState, ribbons } = facePresentation(state, hovered || focused, isStill);
  const live = !isStill && !failed && engines.live ? engines.live : undefined;
  const host = useRef<HTMLSpanElement>(null);
  const mounted = useRef<MountedAvatar | null>(null);
  // The latest face, drawn state and mood, for the mount, which runs only when the living face comes or goes.
  const latest = useRef({ face, drawnState, mood });
  latest.current = { face, drawnState, mood };
  useEffect(() => {
    if (!live || !host.current) return;
    try {
      mounted.current = live.mountFace(host.current, latest.current.face, latest.current.drawnState, latest.current.mood);
    } catch {
      setFailed(true);
      return;
    }
    return () => { mounted.current?.destroy(); mounted.current = null; };
  }, [live]);
  useEffect(() => {
    try { if (live) mounted.current?.update(live.optionsOf(face, drawnState, mood)); } catch { setFailed(true); }
  }, [live, face.shape, face.color, face.eyes, drawnState, mood]);

  const svg = !picture && !live && engines.still ? engines.still.drawStill(face, drawnState, mood) : "";
  return <span ref={root} className="cp-face" role="img" aria-label={label} style={{ width: size, height: size }}
    data-shape={face.shape} data-state={state} data-ribbons={ribbons} data-mood={mood} data-still={isStill || undefined} data-seed={seed}
    onPointerEnter={(event) => { if (!restingMenu && event.pointerType !== "touch") setHovered(true); }}
    onPointerMove={restingMenu && !hovered ? (event) => {
      // Scrolling an entry under a stationary pointer also sends pointerenter.
      if (event.pointerType !== "touch" && (event.movementX || event.movementY)) setHovered(true);
    } : undefined}
    onPointerLeave={() => setHovered(false)}
    onPointerCancel={() => setHovered(false)}
    onFocus={() => setFocused(true)}
    onBlur={() => setFocused(false)}>
    {picture && <img className="cp-face-picture" src={picture} alt="" draggable={false} onError={() => setFailedImage(picture)}/>}
    {live
      ? <span ref={host} key="live" className="cp-face-live" aria-hidden="true"/>
      : !picture && <span key="still" className="cp-face-still" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }}/>}
  </span>;
}
