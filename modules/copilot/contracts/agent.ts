/*
 * The Workspace Agent's identity and rules (WA1; WSA-001, WSA-002, WSA-004, WSA-011, WSA-060 to WSA-066; decisions
 * 0032, 0042, 0043, 0060 and 0061), shared by the server, which keeps and checks them, and the page, which shows them.
 *
 * An agent is one person's: a name from its language's list, a persona that sets how it writes and grants nothing,
 * and a face, an object with a pair of eyes drawn by Open Bot Avatar: a shape out of the workspace's set, a body color
 * and an eyes' color. Its first face is picked from its id, so agents start different without anyone choosing.
 */

export const agentProfileChanged = "copilot.agent.changed";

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
function hashOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** The first face of an agent, picked from its id: what a reset goes back to. */
export function firstFace(seed: string): AgentFace {
  const hash = hashOf(seed);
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

/**
 * The names an agent is first offered, by language (decision 0043): short, friendly and fit for a company. This is
 * the server's own table of them, since the server draws the first name; an organization may replace it with
 * `copilot.agentNames`. The Chinese list waits for the owner's review.
 */
export const agentNames: Record<"en" | "zh", readonly string[]> = {
  en: ["Mochi", "Pixel", "Nova", "Atlas", "Juniper", "Echo", "Orbit", "Sage", "Biscuit", "Comet", "Kiwi", "Tofu"],
  zh: ["团子", "麻薯", "小满", "阿福", "布丁", "年糕", "毛豆", "小橘", "果冻", "花卷", "汤圆", "星星"],
};
/** The list for a language tag: Chinese for `zh…`, English otherwise, until more lists ship. */
export const namesFor = (language: string | undefined) => language?.toLowerCase().startsWith("zh") ? agentNames.zh : agentNames.en;
/** The first name offered to an agent, picked from its id within the list. */
export const firstName = (seed: string, names: readonly string[]) => names[hashOf(`name:${seed}`) % names.length];
/** The longest name an agent may have, in characters. */
export const AGENT_NAME_MAX = 40;

/** What an agent's person and its administrators see of it. */
export interface AgentView {
  id: string;
  /** The member it acts for. */
  person: string;
  name: string;
  /** "Mochi · Ada's agent". */
  label: string;
  persona: AgentPersona;
  face: AgentFace;
  /** Its first face, picked from its id, which a reset goes back to. */
  firstFace: AgentFace;
  /** Suspended while its person is not an active member: it then does nothing and is shown still. */
  state: "active" | "suspended";
  /** The version a change saves against. */
  version: number;
  createdAt: number;
  updatedAt: number;
}

/** A change to an agent, by its person. A face is given whole; a reset gives `firstFace`. */
export interface AgentChange { name?: string; persona?: AgentPersona; face?: AgentFace; expectedVersion: number }

/** One note the agent keeps on its person's work and preferences (WSA-004), theirs to read, correct and clear. */
export interface AgentNote { id: string; text: string; createdAt: number; updatedAt: number }
/** The longest note, in characters, and how many an agent keeps. */
export const AGENT_NOTE_MAX = 1_000;
export const AGENT_NOTES_MAX = 200;

/*
 * The rules (decision 0042, WSA-061). Each is a setting of Copilot, so the configuration service's layers, locks,
 * versions and history carry it: the deployment (its default, file and environment), the organization, the person's
 * groups (the strictest of them), and the person. Each is a limit the levels below may only make stricter.
 */

/** Autonomy (WSA-011), strictest first. */
export const autonomyLevels = ["suggest", "forMe", "forMeAndOthers"] as const;
export type Autonomy = (typeof autonomyLevels)[number];
/** What a person's agent has when nobody chose: For me (WSA-011). */
export const DEFAULT_AUTONOMY: Autonomy = "forMe";
/** A rule about an act, strictest first. */
export const actDecisions = ["forbidden", "ask", "allowed"] as const;
export type ActDecision = (typeof actDecisions)[number];
/** How far the agent may use an app, strictest first. */
export const appAccesses = ["off", "read", "change"] as const;

/** The apps a rule names one by one: the workspace's apps that act on what people keep or send. */
export const agentApps = ["drive", "office", "chat", "mail", "calendar", "contacts", "meet", "sites", "automation", "knowledge", "media"] as const;
export type AgentApp = (typeof agentApps)[number];
/**
 * Apps whose content is kept as Drive's files: the documents of Docs, Sheets and Slides and a Site's draft are files,
 * so Drive's rule holds for them too, and a rule that makes Drive read only stops the editors' changes at the gate.
 */
export const appsInDrive: Readonly<Record<string, AgentApp>> = { office: "drive", sites: "drive" };
const capital = (text: string) => text[0].toUpperCase() + text.slice(1);
/** The setting of an app's rule: `copilot.agentAppDrive`. */
export const appRuleKey = (app: string) => `copilot.agentApp${capital(app)}`;

/** Where the agent speaks for its person (WSA-061): each a rule of its own. */
export const agentChannels = ["chat", "mail", "invitations", "comments"] as const;
export type AgentChannel = (typeof agentChannels)[number];
export const speakRuleKey = (channel: AgentChannel) => `copilot.agentSpeaks${capital(channel)}`;
/**
 * The capabilities that speak for the person, by where they speak. A capability not installed yet is named here so
 * that the rules can be explained for it before its module arrives, as `mail.message.send` is.
 */
export const speakingCapabilities: Record<string, AgentChannel> = {
  "chat.message.send": "chat", "chat.voice.send": "chat", "chat.message.edit": "chat",
  "mail.message.send": "mail", "mail.message.reply": "mail", "mail.message.forward": "mail", "mail.draft.send": "mail",
  "calendar.event.invite": "invitations", "calendar.invitation.respond": "invitations", "calendar.event.create": "invitations",
  "office.comment.add": "comments", "office.comment.reply": "comments", "drive.comment.add": "comments",
};
/** The effect of a capability that is named above and not installed, for explaining it. */
export const knownEffects: Record<string, "none" | "write" | "external" | "destructive"> = {
  "mail.message.send": "external", "mail.message.reply": "external", "mail.message.forward": "external", "mail.draft.send": "external",
};

/** The rule of each kind of act, by a capability's effect. */
export const actRuleKeys = {
  none: "copilot.agentReadActions", write: "copilot.agentWriteActions", external: "copilot.agentExternalActions", destructive: "copilot.agentDestructiveActions",
} as const;
export const AUTONOMY_RULE = "copilot.agentAutonomy";
export const PROACTIVE_RULE = "copilot.agentProactive";
export const MEMORY_RULE = "copilot.agentMemory";
/** Mail that leaves the organization: a mail capability whose effect is external. */
export const OUTSIDE_MAIL_RULE = "copilot.agentOutsideMail";
export const NAMES_SETTING = "copilot.agentNames";

/** Every rule's setting, in the order the settings show them. */
export const agentRuleKeys = [
  AUTONOMY_RULE, PROACTIVE_RULE, MEMORY_RULE, ...Object.values(actRuleKeys), OUTSIDE_MAIL_RULE,
  ...agentChannels.map(speakRuleKey), ...agentApps.map(appRuleKey),
];

/** Who set a rule: the deployment, the organization, the person's groups or the person; `default` when nobody did. */
export type RuleLevel = "default" | "deployment" | "organization" | "group" | "person";

/** One rule as it is in effect for a person's agent, and what is left for the person to choose (WSA-064). */
export interface AgentRule {
  key: string;
  /** Strictest first. */
  options: string[];
  value: string | boolean;
  level: RuleLevel;
  /** The groups whose rule is in effect, when the level is `group`. */
  groups?: string[];
  /** Locked by a level above the person: they cannot change it. */
  locked?: { level: RuleLevel; reason: string };
  /** The person's own value, when they set one, and the version to save against. */
  own?: string | boolean;
  version: number;
  /** Each value, whether the person may choose it, and why not. */
  choices: { value: string | boolean; available: boolean; reason?: string }[];
  /** The person's own value is not the one in effect: a level above holds it, as `level` says. */
  overridden?: boolean;
}

/** What the rules say of one capability for a person's agent (WSA-064, `copilot.policy.explain`). */
export interface PolicyExplanation {
  capability: string;
  module: string;
  effect: "none" | "write" | "external" | "destructive";
  /** Whether the capability is installed here; one that is not is explained from what the rules know of it. */
  installed: boolean;
  /** The rule in effect: the strictest of those that apply. */
  decision: ActDecision;
  /** The rule that decided, with its value, its level and its lock. */
  rule: { key: string; value: string | boolean; level: RuleLevel; groups?: string[]; locked?: { level: RuleLevel; reason: string } };
  /** In words, for a person and for a model. */
  because: string;
  /** Every rule that applies, with what it says of this capability. */
  rules: { key: string; value: string | boolean; level: RuleLevel; decision: ActDecision }[];
}
