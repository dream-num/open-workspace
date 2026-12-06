import type { ConfigLayer, ConfigValue, EffectiveSetting } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  actDecisions, actRuleKeys, agentApps, APPOINTMENT_RULES, appointingCapabilities, appsInDrive, agentChannels, AUTONOMY_RULE, autonomyLevels, appAccesses, appRuleKey, DEFAULT_AUTONOMY,
  delegationRulings, FORM_SUBMIT_RULE, HOST_ACT_RULES, knownEffects, MEETING_POLICY_RULES, MEMORY_RULE, NAMES_SETTING, OUTSIDE_MAIL_RULE, PROACTIVE_RULE, SPACE_ACT_RULES, SPACE_POLICY_RULES,
  speakingCapabilities, speakRuleKey, agentRuleKeys,
  type ActDecision, type AgentRule, type Autonomy, type DelegationPolicyRuling, type PolicyExplanation, type RuleLevel,
} from "@open-workspace/copilot-contracts";
import type { DelegationRole, ListedRuling } from "@open-workspace/core/agent-delegation";
import type { AgentLimit, AgentPolicy } from "@open-workspace/server-core/agents";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * What a person's agent may do (WA1; WSA-011, WSA-060 to WSA-066; decision 0042). Each rule is a setting of Copilot
 * that narrows, at four levels: the deployment (the module's default, the deployment file and the environment), the
 * organization, the person's groups and the person. The configuration service composes them: a level may only make a
 * rule stricter, a lock holds it for the levels below, and across a person's groups the strictest wins. This file
 * turns the settings into what the agent may do with one capability, and says why, for the gate before every call,
 * for the authorization service's cut of an app, and for `copilot.policy.explain`.
 */

type Effect = PolicyExplanation["effect"];
const scopes = ["organization", "group", "user"] as ServerConfigDefinition["scopes"];
const act = (key: string, label: string, description: string, fallback: ActDecision, floor = false): ServerConfigDefinition => ({
  key, version: 1, type: "enum", options: [...actDecisions], optionLabels: { forbidden: "Forbidden", ask: "Ask first", allowed: "Allowed" }, label, description, default: fallback, scopes, narrows: true, ...(floor ? { floor: true } : {}), effect: "live",
});
const roleAct = (key: string, label: string, description: string, freeLabel: string, fallback: DelegationPolicyRuling = "free"): ServerConfigDefinition => ({
  key, version: 1, type: "enum", options: [...delegationRulings], optionLabels: { never: "Never", ask: "Ask first", free: freeLabel }, label, description, default: fallback, scopes, narrows: true, effect: "live",
});
const appNames: Record<string, string> = {
  drive: "Drive", office: "Docs, Sheets and Slides", chat: "Chat", mail: "Mail", calendar: "Calendar", contacts: "Contacts", meet: "Meet",
  sites: "Sites", automation: "Flows", knowledge: "Knowledge", media: "Images and videos",
};
const channelNames: Record<string, string> = { chat: "in Chat", mail: "by mail", invitations: "with invitations", comments: "in comments" };

/** The rules, as settings. `copilot.agentExternalActions` keeps the meaning C1 gave it. */
export const policySettings: ServerConfigDefinition[] = [
  {
    key: AUTONOMY_RULE, version: 1, type: "enum", options: [...autonomyLevels], default: "forMeAndOthers", scopes, narrows: true, effect: "live",
    label: "Agent autonomy",
    description: "How far a person's agent goes before asking (WSA-011): suggest proposes everything, forMe does what affects only its person and proposes the rest, forMeAndOthers also does what its person's rules allow toward others. A level sets the most the levels below may choose, or fixes it with a lock; a person who chose nothing has forMe.",
  },
  {
    key: PROACTIVE_RULE, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Agent proactive mode", description: "Whether a person's agent works on its own, on a schedule and on events, besides answering in Copilot. On unless a level above turns it off.",
  },
  {
    key: MEMORY_RULE, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Agent memory", description: "Whether a person's agent keeps notes on its person's work and preferences, which its person reads, corrects and clears.",
  },
  act(actRuleKeys.none, "Agent reading", "Whether a person's agent may call capabilities that only read: allowed, ask first or forbidden.", "allowed"),
  act(actRuleKeys.write, "Agent changes", "Whether a person's agent may call capabilities that change something in the workspace: allowed, ask first or forbidden.", "allowed"),
  act(actRuleKeys.external, "Agent actions outside the workspace", "The most an agent may do outside the workspace: forbid the action, ask first, or allow it.", "ask", true),
  act(actRuleKeys.destructive, "Agent actions that cannot be undone", "Whether a person's agent may call capabilities that cannot be undone, such as deleting for good: ask first by default, or forbidden.", "ask", true),
  act(OUTSIDE_MAIL_RULE, "Agent mail outside the organization", "Whether a person's agent may send mail that leaves the organization: allowed, ask first or forbidden.", "ask"),
  act(FORM_SUBMIT_RULE, "Agent submitting forms", "Whether a person's agent may submit a form response on their behalf: ask first by default (show before submitting), allowed, or forbidden.", "ask"),
  ...agentChannels.map((channel) => act(speakRuleKey(channel), `Agent speaking ${channelNames[channel]}`,
    `Whether a person's agent may speak for its person ${channelNames[channel]}: allowed, ask first or forbidden. What affects others is still proposed under the autonomy For me.`, "allowed")),
  ...agentApps.map((app): ServerConfigDefinition => ({
    key: appRuleKey(app), version: 1, type: "enum", options: [...appAccesses], default: "change", scopes, narrows: true, effect: "live",
    label: `Agent use of ${appNames[app]}`, description: `How far a person's agent may use ${appNames[app]}: off, read only, or may change. It never holds more there than its person does.`,
  })),
  ...([
    ["host", "Agents host meetings", "Whether a person's agent may be appointed to host one of their meetings. On unless a level above turns it off; turned off, appointing it is shown disabled with this rule."],
    ["attendee", "Agents attend meetings for their person", "Whether a person's agent may attend a meeting for them while they are away. On unless a level above turns it off."],
    ["spaceAgent", "Agents manage spaces", "Whether a person's agent may be appointed to manage a Chat space. On unless a level above turns it off."],
  ] as const).map(([role, label, description]): ServerConfigDefinition => ({ key: APPOINTMENT_RULES[role], version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live", label, description })),
  // Meeting hosting & hearing rules at four narrowing levels (AGH-030, HAT-16, decision 0042).
  { key: MEETING_POLICY_RULES.hear, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Agents hear meetings (rule)", description: "Whether an appointed agent may hear a live call. On unless a level above turns it off." },
  { key: MEETING_POLICY_RULES.hearWithGuests, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Agents hear meetings with guests (rule)", description: "Whether an appointed agent may hear a live call while a guest is present. Turned off, hearing refuses guests and stops if a guest joins." },
  roleAct(MEETING_POLICY_RULES.removeParticipant, "Hosting agent: remove participant", "The most a hosting agent may do for removing a participant from a call: never, ask the host first, or free (if the host allows).", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.endCall, "Hosting agent: end call", "The most a hosting agent may do for ending a call: never, ask the host first, or free (if the host allows).", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.record, "Hosting agent: start or stop recording", "The most a hosting agent may do for starting or stopping a meeting recording: never, ask the host first, or free.", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.admit, "Hosting agent: admit from waiting room", "The most a hosting agent may do for admitting participants from the waiting room: never, ask the host first, or free.", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.mute, "Hosting agent: mute and manage hands", "The most a hosting agent may do for muting participants and lowering raised hands: never, ask the host first, or free.", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.lock, "Hosting agent: lock meeting", "The most a hosting agent may do for locking a meeting or changing publish rules: never, ask the host first, or free.", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.message, "Hosting agent: speak and post in call chat", "The most a hosting agent may do for speaking aloud and posting messages in the call chat: never, ask first, or free.", "Free (if host allows)"),
  roleAct(MEETING_POLICY_RULES.agenda, "Hosting agent: manage agenda and notes", "The most a hosting agent may do for advancing the agenda, parking topics, recording decisions and open questions: never, ask first, or free.", "Free (if host allows)"),
  // Space managing rules at four narrowing levels (AGH-030, HAT-16, decision 0042).
  { key: SPACE_POLICY_RULES.managedMode, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Space agents: managed mode", description: "Whether a space manager may turn managed mode on so the space's agent acts without being mentioned. Turned off, space agents act only when mentioned." },
  { key: SPACE_POLICY_RULES.organizationAgent, version: 1, type: "boolean", default: true, scopes, narrows: true, effect: "live",
    label: "Space agents: organization agents in spaces", description: "Whether a space manager may appoint the organization's agent to a space it was given. Turned off, only personal agents may be appointed." },
  roleAct(SPACE_POLICY_RULES.pin, "Space agent: pin and unpin messages", "The most a space agent may do for pinning or unpinning messages: never, ask a manager first, or free.", "Free (if manager allows)"),
  roleAct(SPACE_POLICY_RULES.decisionLog, "Space agent: write to decision log", "The most a space agent may do for recording decisions into the space's decision log: never, ask a manager first, or free.", "Free (if manager allows)"),
  roleAct(SPACE_POLICY_RULES.admit, "Space agent: admit join requests and propose members", "The most a space agent may do for admitting join requests or proposing members: never, ask a manager first, or free (within the space's admission rules).", "Free (if manager allows)"),
  roleAct(SPACE_POLICY_RULES.todos, "Space agent: propose and remind to-dos", "The most a space agent may do for proposing personal to-dos and posting reminders: never, ask first, or free.", "Free (if manager allows)"),
  roleAct(SPACE_POLICY_RULES.summaries, "Space agent: post digests and conclusions", "The most a space agent may do for posting space digests and thread conclusions: never, ask first, or free.", "Free (if manager allows)"),
  roleAct(SPACE_POLICY_RULES.answer, "Space agent: answer questions and welcome members", "The most a space agent may do for answering questions and welcoming new members in a space: never, ask first, or free.", "Free (if manager allows)"),
  {
    key: NAMES_SETTING, version: 1, type: "list", scopes: ["organization"], effect: "live",
    label: "Names offered to agents", description: "The names a new agent is offered, in place of the workspace's lists by language. A member's name is never offered.",
  },
];

const levelOf = (layer: ConfigLayer): RuleLevel => layer === "default" ? "default" : layer === "file" || layer === "environment" ? "deployment"
  : layer === "group" ? "group" : layer === "user" ? "person" : "organization";
const words: Record<RuleLevel, string> = { default: "the workspace's default", deployment: "the deployment", organization: "the organization", group: "a group", person: "its person" };
export const levelWords = (level: RuleLevel, groups?: string[]) => level === "group" && groups?.length ? `the group ${groups.join(", ")}` : words[level];
const strictness = (value: ActDecision) => actDecisions.indexOf(value);

export interface Policy extends AgentPolicy {
  /** Every rule in effect for the caller's agent, with its level, its lock and what is left for the caller (WSA-064). */
  rules(context: ExecutionContext): Promise<AgentRule[]>;
  /** The caller changes their own value of a rule, within what the levels above leave (WSA-063). */
  change(context: ExecutionContext, key: string, value: ConfigValue | null, expectedVersion: number): Promise<AgentRule>;
  /** What the rules say of one capability for the caller's agent, and why. */
  explain(context: ExecutionContext, capability: string): Promise<PolicyExplanation>;
  /** The autonomy in effect: the person's own choice, For me when nobody chose, within the levels above. */
  autonomy(context: ExecutionContext): Promise<{ value: Autonomy; level: RuleLevel; locked?: { level: RuleLevel; reason: string } }>;
  /** The most the agent may do in an app now, for the authorization service. */
  appLimit(context: ExecutionContext, module: string): Promise<AgentLimit>;
  /** Whether the agent keeps notes for this person now. */
  memory(context: ExecutionContext): Promise<boolean>;
  /** The rule that forbids this person's agent to be appointed in the role now, with its level, or `undefined` (AGH-030, HAT-04). */
  appointing(workspace: string, person: string, role: keyof typeof APPOINTMENT_RULES): Promise<{ rule: { key: string; level: RuleLevel }; because: string } | undefined>;
  /** The most an appointed agent in this role may do for one capability at four levels (AGH-030, HAT-16). */
  delegationMost(workspace: string, person: string, role: DelegationRole, capability: string): Promise<{ ruling: ListedRuling; rule: { key: string; level: RuleLevel }; locked?: { level: RuleLevel; reason: string } } | undefined>;
  /** Four-level room hearing policy for a person's hosted meeting (AGH-030). */
  hearing(workspace: string, person: string): Promise<{ allowed: boolean; withGuests: boolean; rule?: { key: string; level: RuleLevel }; because?: string; guestsRule?: { key: string; level: RuleLevel }; guestsBecause?: string }>;
  /** Four-level space agent policy for a manager (AGH-030). */
  space(workspace: string, person: string): Promise<{ managedMode: boolean; organizationAgent: boolean; managedModeRule?: { key: string; level: RuleLevel }; managedBecause?: string; organizationAgentRule?: { key: string; level: RuleLevel }; organizationBecause?: string }>;
}

export function createPolicy(configuration: ConfigurationService, effectOf: (capability: string) => Effect | undefined): Policy {
  const at = (context: ExecutionContext) => placesOf(context.workspace, context.actor.id);
  const resolve = (context: ExecutionContext, key: string) => configuration.resolve(key, at(context));
  const lockOf = (effective: EffectiveSetting) => effective.locked && effective.locked.by !== "user" ? { level: levelOf(effective.locked.by), reason: effective.locked.reason } : undefined;

  async function autonomy(context: ExecutionContext) {
    const effective = await resolve(context, AUTONOMY_RULE);
    const value = effective.value as Autonomy;
    const locked = lockOf(effective);
    // A level may make For me looser only by fixing it: otherwise a person who chose nothing has For me (WSA-011).
    if (effective.source !== "user" && !locked && autonomyLevels.indexOf(value) > autonomyLevels.indexOf(DEFAULT_AUTONOMY)) return { value: DEFAULT_AUTONOMY, level: "default" as RuleLevel };
    return { value, level: levelOf(effective.source), ...(locked ? { locked } : {}) };
  }

  async function rule(context: ExecutionContext, key: string): Promise<AgentRule> {
    const definition = configuration.definition(key);
    if (!definition) throw new WorkspaceError("not_found", `${key} is not a rule of the agent.`);
    const [effective, own] = await Promise.all([resolve(context, key), configuration.stored(key, "user", at(context))]);
    // What the levels above leave: the rule as it would be without the person's own value.
    const above = own.value === undefined ? effective : await configuration.preview(key, "user", at(context), { expectedVersion: own.version, actor: context.actor.id }).catch(() => effective);
    const locked = lockOf(effective);
    const options: (string | boolean)[] = definition.type === "boolean" ? [false, true] : definition.options ?? [];
    const upper = above.value;
    const index = (value: unknown) => definition.type === "boolean" ? (value ? 1 : 0) : options.indexOf(value as string);
    const aboveLevel = levelOf(above.source);
    const choices = options.map((value) => {
      if (locked) return { value, available: value === effective.value, ...(value === effective.value ? {} : { reason: `Locked by ${levelWords(locked.level)}: ${locked.reason}` }) };
      if (upper === undefined || index(value) <= index(upper)) return { value, available: true };
      const strictest = index(upper) === 0 && definition.type !== "boolean";
      return { value, available: false, reason: strictest ? `${capitalized(levelWords(aboveLevel, above.sourceGroups))} forbids it.` : `${capitalized(levelWords(aboveLevel, above.sourceGroups))} allows at most ${String(upper)}.` };
    });
    let value = effective.value as string | boolean;
    let level = levelOf(effective.source);
    if (key === AUTONOMY_RULE) ({ value, level } = await autonomy(context));
    return {
      key, options: options.map(String), value, level, ...(effective.sourceGroups?.length && level === "group" ? { groups: effective.sourceGroups } : {}),
      ...(locked ? { locked } : {}), ...(own.value !== undefined ? { own: own.value as string | boolean } : {}), version: own.version,
      choices, ...(own.value !== undefined && own.value !== value ? { overridden: true } : {}),
    };
  }

  type Applied = PolicyExplanation["rules"][number] & { groups?: string[]; locked?: { level: RuleLevel; reason: string } };
  async function applied(context: ExecutionContext, capability: string, module: string, effect: Effect): Promise<Applied[]> {
    const found: Applied[] = [];
    const add = async (key: string, decide: (value: string | boolean) => ActDecision) => {
      const effective = await resolve(context, key);
      const locked = lockOf(effective);
      found.push({ key, value: effective.value as string | boolean, level: levelOf(effective.source), decision: decide(effective.value as string | boolean),
        ...(effective.sourceGroups?.length && effective.source === "group" ? { groups: effective.sourceGroups } : {}), ...(locked ? { locked } : {}) });
    };
    const appRule = (value: string | boolean): ActDecision => value === "off" ? "forbidden" : value === "read" && effect !== "none" ? "forbidden" : "allowed";
    if ((agentApps as readonly string[]).includes(module)) await add(appRuleKey(module), appRule);
    if (appsInDrive[module]) await add(appRuleKey(appsInDrive[module]), appRule);
    await add(actRuleKeys[effect], (value) => value as ActDecision);
    const channel = speakingCapabilities[capability];
    if (channel) await add(speakRuleKey(channel), (value) => value as ActDecision);
    if (module === "mail" && effect === "external") await add(OUTSIDE_MAIL_RULE, (value) => value as ActDecision);
    if (capability === "forms.response.submit") await add(FORM_SUBMIT_RULE, (value) => value as ActDecision);
    // Appointing the person's agent in a role is forbidden where the role's rule is off (HAT-04).
    const role = appointingCapabilities[capability];
    if (role) await add(APPOINTMENT_RULES[role], (value) => value === false ? "forbidden" : "allowed");
    // Meeting hosting, room hearing, and space managing 4-level rules (AGH-030, HAT-16).
    const rulingToDecision = (value: string | boolean): ActDecision => value === "never" ? "forbidden" : value === "ask" ? "ask" : "allowed";
    if (capability === "meet.listening.set") await add(MEETING_POLICY_RULES.hear, (value) => value === false ? "forbidden" : "allowed");
    if (capability === "chat.agent.mode.set") await add(SPACE_POLICY_RULES.managedMode, (value) => value === false ? "forbidden" : "allowed");
    const hostRule = HOST_ACT_RULES[capability];
    if (hostRule) await add(hostRule, rulingToDecision);
    const spaceRule = capability !== "chat.message.send" && capability !== "chat.message.remove" ? SPACE_ACT_RULES[capability] : undefined;
    if (spaceRule) await add(spaceRule, rulingToDecision);
    const level = await autonomy(context);
    // What affects others: what leaves the workspace and what speaks for the person. WA3's rules toward others come later.
    const others = effect === "external" || Boolean(channel);
    const decision: ActDecision = effect === "none" ? "allowed" : level.value === "suggest" ? "ask" : level.value === "forMe" && others ? "ask" : "allowed";
    found.push({ key: AUTONOMY_RULE, value: level.value, level: level.level, decision, ...(level.locked ? { locked: level.locked } : {}) });
    return found;
  }

  const policy: Policy = {
    async decide(context, capability) {
      const { decision, rule } = await policy.explain(context, capability.id);
      const source = `${rule.key} is ${String(rule.value)}, set by ${levelWords(rule.level, rule.groups)}`;
      const reason = capability.effect === "external" ? "It reaches outside the workspace. " : capability.effect === "destructive" ? "It cannot be undone. " : "";
      const because = decision === "ask" ? `${reason}The agent asks first: ${source}.`
        : decision === "forbidden" ? `The agent's rules forbid this call: ${source}. Do not try it again.` : source;
      return { decision, rule: { key: rule.key, level: rule.level }, because };
    },
    async rules(context) {
      return Promise.all(agentRuleKeys.map((key) => rule(context, key)));
    },
    async change(context, key, value, expectedVersion) {
      if (!agentRuleKeys.includes(key)) throw new WorkspaceError("not_found", `${key} is not a rule of the agent.`);
      const before = await rule(context, key);
      if (value !== null) {
        const choice = before.choices.find((entry) => entry.value === value);
        if (!choice) throw new WorkspaceError("invalid_input", `${key} is one of ${before.options.join(", ")}.`);
        if (!choice.available) throw new WorkspaceError("forbidden", `${key} cannot be ${String(value)} for this agent: ${choice.reason}`);
      }
      await configuration.change(key, "user", at(context), { ...(value === null ? {} : { value }), expectedVersion, actor: context.actor.id }, context);
      return rule(context, key);
    },
    async explain(context, capability) {
      const module = capability.split(".")[0];
      const declared = effectOf(capability);
      const effect = declared ?? knownEffects[capability] ?? "write";
      const rules = await applied(context, capability, module, effect);
      const strictest = Math.min(...rules.map((entry) => strictness(entry.decision)));
      const deciding = rules.filter((entry) => strictness(entry.decision) === strictest);
      // Of rules equally strict, one a level set says more than a default does.
      const chosen = deciding.find((entry) => entry.level !== "default") ?? deciding[0];
      const decision = actDecisions[strictest];
      const verb = decision === "allowed" ? "may call it" : decision === "ask" ? "asks its person first" : "may not call it";
      return {
        capability, module, effect, installed: declared !== undefined, decision,
        rule: { key: chosen.key, value: chosen.value, level: chosen.level, ...(chosen.groups ? { groups: chosen.groups } : {}), ...(chosen.locked ? { locked: chosen.locked } : {}) },
        because: `The agent ${verb}: ${chosen.key} is ${String(chosen.value)}, set by ${levelWords(chosen.level, chosen.groups)}${chosen.locked ? ", locked" : ""}.`,
        rules: rules.map(({ key, value, level, decision: each }) => ({ key, value, level, decision: each })),
      };
    },
    autonomy,
    async appLimit(context, module) {
      if (!(agentApps as readonly string[]).includes(module)) return { access: "change" };
      const effective = await resolve(context, appRuleKey(module));
      return { access: effective.value as AgentLimit["access"], rule: appRuleKey(module), level: levelOf(effective.source) };
    },
    async memory(context) {
      return (await configuration.value<boolean>(MEMORY_RULE, at(context))) !== false;
    },
    async appointing(workspace, person, role) {
      const key = APPOINTMENT_RULES[role];
      const effective = await configuration.resolve(key, placesOf(workspace, person));
      if (effective.value !== false) return undefined;
      const level = levelOf(effective.source);
      const groups = effective.source === "group" ? effective.sourceGroups : undefined;
      return { rule: { key, level }, because: `Agents may not be appointed to this role here: ${key} is off, set by ${levelWords(level, groups)}.` };
    },
    async delegationMost(workspace, person, role, capability) {
      const key = role === "host" ? HOST_ACT_RULES[capability] : role === "spaceAgent" ? SPACE_ACT_RULES[capability] : undefined;
      if (!key) return undefined;
      const effective = await configuration.resolve(key, placesOf(workspace, person));
      const ruling = (effective.value as ListedRuling | undefined) ?? "free";
      const level = levelOf(effective.source);
      const locked = lockOf(effective);
      return { ruling, rule: { key, level }, ...(locked ? { locked } : {}) };
    },
    async hearing(workspace, person) {
      const atPerson = placesOf(workspace, person);
      const [hear, guests] = await Promise.all([
        configuration.resolve(MEETING_POLICY_RULES.hear, atPerson),
        configuration.resolve(MEETING_POLICY_RULES.hearWithGuests, atPerson),
      ]);
      const hearLevel = levelOf(hear.source);
      const hearGroups = hear.source === "group" ? hear.sourceGroups : undefined;
      const guestsLevel = levelOf(guests.source);
      const guestsGroups = guests.source === "group" ? guests.sourceGroups : undefined;
      return {
        allowed: hear.value !== false,
        withGuests: guests.value !== false,
        ...(hear.value === false ? { rule: { key: MEETING_POLICY_RULES.hear, level: hearLevel }, because: `Agents may not hear meetings here: ${MEETING_POLICY_RULES.hear} is off, set by ${levelWords(hearLevel, hearGroups)}.` } : {}),
        ...(guests.value === false ? { guestsRule: { key: MEETING_POLICY_RULES.hearWithGuests, level: guestsLevel }, guestsBecause: `Agents may not hear meetings while guests are present: ${MEETING_POLICY_RULES.hearWithGuests} is off, set by ${levelWords(guestsLevel, guestsGroups)}.` } : {}),
      };
    },
    async space(workspace, person) {
      const atPerson = placesOf(workspace, person);
      const [managed, orgAgent] = await Promise.all([
        configuration.resolve(SPACE_POLICY_RULES.managedMode, atPerson),
        configuration.resolve(SPACE_POLICY_RULES.organizationAgent, atPerson),
      ]);
      const managedLevel = levelOf(managed.source);
      const managedGroups = managed.source === "group" ? managed.sourceGroups : undefined;
      const orgLevel = levelOf(orgAgent.source);
      const orgGroups = orgAgent.source === "group" ? orgAgent.sourceGroups : undefined;
      return {
        managedMode: managed.value !== false,
        organizationAgent: orgAgent.value !== false,
        ...(managed.value === false ? { managedModeRule: { key: SPACE_POLICY_RULES.managedMode, level: managedLevel }, managedBecause: `Space agents may not run in managed mode here: ${SPACE_POLICY_RULES.managedMode} is off, set by ${levelWords(managedLevel, managedGroups)}.` } : {}),
        ...(orgAgent.value === false ? { organizationAgentRule: { key: SPACE_POLICY_RULES.organizationAgent, level: orgLevel }, organizationBecause: `Organization agents may not be appointed to spaces here: ${SPACE_POLICY_RULES.organizationAgent} is off, set by ${levelWords(orgLevel, orgGroups)}.` } : {}),
      };
    },
  };
  return policy;
}

const capitalized = (text: string) => text[0].toUpperCase() + text.slice(1);
