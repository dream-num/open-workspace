import { agentSeedHash, type AgentFace, type AgentOwnerBadge, type AgentPersona } from "@open-workspace/core/agent-face";
export * from "@open-workspace/core/agent-face";

/*
 * The Workspace Agent's identity and rules (WA1; WSA-001, WSA-002, WSA-004, WSA-011, WSA-060 to WSA-066; decisions
 * 0032, 0042, 0043, 0060 and 0061), shared by the server, which keeps and checks them, and the page, which shows them.
 *
 * An agent is one person's: a name from its language's list, a persona that sets how it writes and grants nothing,
 * and a face, an object with a pair of eyes drawn by Open Bot Avatar: a shape out of the workspace's set, a body color
 * and an eyes' color. Its first face is picked from its id, so agents start different without anyone choosing.
 */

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
export const firstName = (seed: string, names: readonly string[]) => names[agentSeedHash(`name:${seed}`) % names.length];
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
  /** Who this agent belongs to, for composite agent avatars (AGV1). */
  owner?: AgentOwnerBadge;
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
/** The most an appointed agent may do for one role act, strictest first (AGH-030). */
export const delegationRulings = ["never", "ask", "free"] as const;
export type DelegationPolicyRuling = (typeof delegationRulings)[number];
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
/** Submitting a form response on the person's behalf (BP56 C.4: ask-list by default so the agent shows answers first). */
export const FORM_SUBMIT_RULE = "copilot.agentSubmitForms";
export const NAMES_SETTING = "copilot.agentNames";

/**
 * Whether a person's agent may be appointed to a place in a role (AGH-030, HAT-04): hosting a call, attending one for
 * its absent person, managing a Chat space. Each is a rule at decision 0042's levels, on unless a level turns it off,
 * and the strictest of a person's groups wins. The keeper of appointments asks it before each appointment.
 */
export const APPOINTMENT_RULES = { host: "copilot.agentHosts", attendee: "copilot.agentAttends", spaceAgent: "copilot.agentManagesSpaces" } as const;
/** The capabilities that appoint a person's agent in a role, so that explaining one names the role's rule. */
export const appointingCapabilities: Record<string, keyof typeof APPOINTMENT_RULES> = { "meet.agent.appoint": "host", "chat.agent.appoint": "spaceAgent" };

/** Four-level rules for meeting hosting & hearing (AGH-030, decision 0042). */
export const MEETING_POLICY_RULES = {
  hear: "copilot.agentHearsMeetings",
  hearWithGuests: "copilot.agentHearsWithGuests",
  removeParticipant: "copilot.agentHostRemoveParticipant",
  endCall: "copilot.agentHostEndCall",
  record: "copilot.agentHostRecord",
  admit: "copilot.agentHostAdmit",
  mute: "copilot.agentHostMute",
  lock: "copilot.agentHostLock",
  message: "copilot.agentHostMessage",
  agenda: "copilot.agentHostAgenda",
} as const;

/** Four-level rules for space managing agents (AGH-030, decision 0042). */
export const SPACE_POLICY_RULES = {
  managedMode: "copilot.agentSpaceManagedMode",
  organizationAgent: "copilot.agentOrganizationAgentSpaces",
  pin: "copilot.agentSpacePin",
  decisionLog: "copilot.agentSpaceDecisionLog",
  admit: "copilot.agentSpaceAdmit",
  todos: "copilot.agentSpaceTodos",
  summaries: "copilot.agentSpaceSummaries",
  answer: "copilot.agentSpaceAnswer",
} as const;

/** Which 4-level policy rule governs each meeting host act (AGH-030, HAT-16). */
export const HOST_ACT_RULES: Readonly<Record<string, string>> = {
  "rtc.participant.remove": MEETING_POLICY_RULES.removeParticipant,
  "rtc.call.end": MEETING_POLICY_RULES.endCall,
  "rtc.call.update": MEETING_POLICY_RULES.lock,
  "recording.recording.start": MEETING_POLICY_RULES.record,
  "recording.recording.stop": MEETING_POLICY_RULES.record,
  "rtc.participant.admit": MEETING_POLICY_RULES.admit,
  "rtc.participant.restrict": MEETING_POLICY_RULES.mute,
  "rtc.hand.lower": MEETING_POLICY_RULES.mute,
  "meet.hand.next": MEETING_POLICY_RULES.mute,
  "meet.message.post": MEETING_POLICY_RULES.message,
  "meet.agent.say": MEETING_POLICY_RULES.message,
  "meet.agenda.update": MEETING_POLICY_RULES.agenda,
  "meet.agenda.advance": MEETING_POLICY_RULES.agenda,
  "meet.agenda.park": MEETING_POLICY_RULES.agenda,
  "meet.agenda.decide": MEETING_POLICY_RULES.agenda,
  "meet.openquestion.add": MEETING_POLICY_RULES.agenda,
};

/** Which 4-level policy rule governs each space managing act (AGH-030, HAT-16). */
export const SPACE_ACT_RULES: Readonly<Record<string, string>> = {
  "chat.message.pin": SPACE_POLICY_RULES.pin,
  "chat.message.unpin": SPACE_POLICY_RULES.pin,
  "chat.agent.decision": SPACE_POLICY_RULES.decisionLog,
  "chat.join.admit": SPACE_POLICY_RULES.admit,
  "chat.member.add": SPACE_POLICY_RULES.admit,
  "chat.agent.todos.propose": SPACE_POLICY_RULES.todos,
  "chat.agent.todos.remind": SPACE_POLICY_RULES.todos,
  "chat.agent.todos.weekly": SPACE_POLICY_RULES.todos,
  "chat.agent.digest": SPACE_POLICY_RULES.summaries,
  "chat.agent.conclude": SPACE_POLICY_RULES.summaries,
  "chat.agent.answer": SPACE_POLICY_RULES.answer,
  "chat.agent.welcome": SPACE_POLICY_RULES.answer,
  "chat.message.send": SPACE_POLICY_RULES.answer,
  "chat.message.remove": SPACE_POLICY_RULES.answer,
};

/** Every rule's setting, in the order the settings show them. */
export const agentRuleKeys = [
  AUTONOMY_RULE, PROACTIVE_RULE, MEMORY_RULE, ...Object.values(actRuleKeys), OUTSIDE_MAIL_RULE, FORM_SUBMIT_RULE,
  ...agentChannels.map(speakRuleKey), ...agentApps.map(appRuleKey), ...Object.values(APPOINTMENT_RULES),
  ...Object.values(MEETING_POLICY_RULES), ...Object.values(SPACE_POLICY_RULES),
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
