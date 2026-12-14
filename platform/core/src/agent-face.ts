import type { JsonSchema } from "./capability.ts";

/** Shared by the personal agent and the dedicated assistant of a Chat space. */
export const AGENT_NAME_MAX = 40;

/** The workspace's set of shapes (decision 0061): the package's seven, then the gallery's sixteen. */
export const agentShapes = [
  "controller", "barbell", "mug", "lightbulb", "chat-bubble", "sprout", "watering-can",
  "book", "brain", "bull", "bunny", "camera", "cat", "cloud", "egg", "ghost", "magnifier", "paint-brush", "palette", "rocket", "shield", "star", "witch-hat",
] as const;
export type AgentShape = (typeof agentShapes)[number];

/**
 * The palette of eleven a body color is picked from, Open Bot Avatar's own: the swatches of its editor, in their
 * order (`apps/site/src/studio/look.ts` of its repository at 0.4.0). Any other color may be given. The name is the
 * message a swatch is read by (`copilot.color.<name>`).
 */
export const agentColors = [
  { value: "#f4f4f4", name: "white" }, { value: "#a8693f", name: "brown" }, { value: "#f2384b", name: "red" },
  { value: "#ff6a1a", name: "orange" }, { value: "#f8a01c", name: "amber" }, { value: "#1fbf68", name: "green" },
  { value: "#14b3a5", name: "teal" }, { value: "#1f7cf2", name: "blue" }, { value: "#8b5cf6", name: "purple" },
  { value: "#ec4899", name: "pink" }, { value: "#7a7a7a", name: "gray" },
] as const;
export const agentPalette: readonly string[] = agentColors.map((color) => color.value);
/**
 * The colors a first face is picked from: the palette without its quiet white and gray, as the package's editor
 * colors a face nobody colored, so that a first face stands out on the page.
 */
const firstColors = agentColors.filter((color) => color.name !== "white" && color.name !== "gray").map((color) => color.value);
/** The eyes' colors offered: dark and light. Any other may be given. */
export const agentEyes = ["#202124", "#ffffff"] as const;

export interface AgentFace { shape: AgentShape; color: string; eyes: string }

/** What the agent is doing, as decision 0061 maps a run's events to the face: the package's six states. */
export const faceStates = ["idle", "thinking", "working", "waiting", "blocked", "done"] as const;
export type FaceState = (typeof faceStates)[number];
/** How it feels, on top of any state: pleased when it greets its person and when what it did was accepted. */
export const faceMoods = ["neutral", "happy"] as const;
export type FaceMood = (typeof faceMoods)[number];

/** A color as the face takes it: six hexadecimal digits after #. */
export const AGENT_COLOR = /^#[0-9a-fA-F]{6}$/;

/** FNV-1a, 32 bits: the same id gives the same face on the server and in the page. */
export function agentSeedHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** The first face of an agent, picked from its id: what a reset goes back to. */
export function firstFace(seed: string): AgentFace {
  const hash = agentSeedHash(seed);
  return { shape: agentShapes[hash % agentShapes.length], color: firstColors[Math.floor(hash / agentShapes.length) % firstColors.length], eyes: agentEyes[0] };
}

/** A face drawn at random within the set, as the person's "draw at random" does. `random` is in [0, 1). */
export function randomFace(random: () => number = Math.random): AgentFace {
  return { shape: agentShapes[Math.floor(random() * agentShapes.length)], color: agentPalette[Math.floor(random() * agentPalette.length)], eyes: agentEyes[0] };
}

export const isAgentFace = (value: unknown): value is AgentFace => {
  const face = value as AgentFace | null;
  return Boolean(face && typeof face === "object" && agentShapes.includes(face.shape) && AGENT_COLOR.test(face.color) && AGENT_COLOR.test(face.eyes));
};

export const agentArtworkPath = "/workspace-api/agent-faces/v1";

/** A same-origin still shared across sizes and accounts with the same appearance. */
export function agentArtworkSrc(face: AgentFace, state: FaceState): string | undefined {
  if (!isAgentFace(face)) return;
  return `${agentArtworkPath}/${face.shape}/${face.color.slice(1).toLowerCase()}/${face.eyes.slice(1).toLowerCase()}/${state}.png`;
}

/** An image service can fetch this still without receiving anyone's name, account, organization or access token. */
export function agentArtworkUrl(origin: string | undefined, face: AgentFace, state: FaceState): string | undefined {
  const base = origin && URL.parse(origin);
  if (!base || base.protocol !== "https:" || base.username || base.password) return;
  const src = agentArtworkSrc(face, state);
  if (src) return new URL(src, base.origin).href;
}

/** The personas the workspace ships: each a tone of writing, told to the model, which grants nothing (COP-06). */
export const agentPersonas = {
  cheerful: "Cheerful: upbeat and encouraging, with short sentences and a light touch.",
  calm: "Calm: steady and reassuring, plain words, no exclamation marks.",
  playful: "Playful: friendly and a little witty, without getting in the way of the work.",
  precise: "Precise: exact and brief, numbers and names first, no filler.",
  warm: "Warm: kind and patient, explains what it did and why.",
  direct: "Direct: says the answer first and the reasons after, in as few words as it takes.",
} as const;
export type AgentPersona = keyof typeof agentPersonas;
export const agentPersonaIds = Object.keys(agentPersonas) as AgentPersona[];

const color: JsonSchema = { type: "string", pattern: AGENT_COLOR.source };
export const agentFaceSchema: JsonSchema = {
  type: "object", required: ["shape", "color", "eyes"], additionalProperties: false,
  properties: { shape: { type: "string", enum: [...agentShapes] }, color, eyes: color },
};

export interface OrganizationAgentProfile { face: AgentFace; persona: AgentPersona; homeSpace?: string }
export const organizationAgentProfileSchema: JsonSchema = {
  type: "object", required: ["face", "persona"], additionalProperties: false, properties: {
    face: agentFaceSchema, persona: { type: "string", enum: agentPersonaIds },
    homeSpace: { type: "string", minLength: 1, maxLength: 200, description: "A Chat space to open from company home when both the member and this service have access." },
  },
};

/** Standing of the person or organization an agent belongs to (AGV0, OFF1). */
export const agentOwnerStates = ["active", "suspended", "departed", "erased"] as const;
export type AgentOwnerState = (typeof agentOwnerStates)[number];

/** Who an agent belongs to, carried for composite agent avatars (owner avatar + AgentFace badge). */
export interface AgentOwnerBadge {
  kind: "person" | "organization";
  id?: string;
  name?: string;
  picture?: string;
  state?: AgentOwnerState;
}

export const agentOwnerBadgeSchema: JsonSchema = {
  type: "object",
  required: ["kind"],
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["person", "organization"] },
    id: { type: "string" },
    name: { type: "string" },
    picture: { type: "string" },
    state: { type: "string", enum: [...agentOwnerStates] },
  },
};
