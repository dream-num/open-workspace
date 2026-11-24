import type { AgentFace } from "@open-workspace/copilot-contracts";

/*
 * The agent's face (WSA-001; decisions 0061 and 0060), behind one small interface: the face's definition and the seed it
 * was first picked from, the state the agent is in and its mood, its size, and whether it may move. Decision 0061 has
 * Open Bot Avatar draw and move it, loaded apart from the first script, with its still twin first; the package is not a
 * dependency of the workspace yet, so this draws a plain still placeholder: the body in its color with the eyes, the
 * shape named. Whoever adds the package replaces the body of `AgentFaceView` and nothing that uses it.
 */

/** What the agent is doing, as decision 0061 maps a run's events to the face. */
export type FaceState = "idle" | "thinking" | "working" | "waiting" | "blocked" | "done";

export interface FaceProps {
  face: AgentFace;
  /** The agent's id, which its first face was picked from. */
  seed: string;
  state?: FaceState;
  mood?: "neutral" | "happy";
  size?: number;
  /** Shown still: where nothing may move, with reduced motion, or for a suspended agent. */
  still?: boolean;
  /** What a screen reader says: the agent's label. */
  label: string;
}

/** The eyes' height by state: slits while it waits, as the package draws them. */
const eyeHeight: Record<FaceState, number> = { idle: 12, thinking: 12, working: 12, waiting: 4, blocked: 12, done: 12 };

export function AgentFaceView({ face, seed, state = "idle", mood = "neutral", size = 40, still = false, label }: FaceProps) {
  const height = eyeHeight[state];
  return <svg className="cp-face" role="img" aria-label={label} width={size} height={size} viewBox="0 0 100 100"
    data-shape={face.shape} data-state={state} data-mood={mood} data-still={still || undefined} data-seed={seed}>
    <title>{label}</title>
    <rect x="8" y="12" width="84" height="80" rx="30" fill={face.color}/>
    {state === "blocked"
      ? <><rect x="44" y="28" width="12" height="30" rx="6" fill={face.eyes}/><circle cx="50" cy="70" r="7" fill={face.eyes}/></>
      : <>
        <rect x="30" y={46 - height / 2} width="12" height={height} rx="6" fill={face.eyes}/>
        <rect x="58" y={46 - height / 2} width="12" height={height} rx="6" fill={face.eyes}/>
        {mood === "happy" && <path d="M36 66 Q50 76 64 66" stroke={face.eyes} strokeWidth="5" fill="none" strokeLinecap="round"/>}
      </>}
  </svg>;
}
