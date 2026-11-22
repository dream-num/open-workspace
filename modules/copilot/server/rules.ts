import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * What a Workspace Agent may do (decision 0042, WSA-060 to WSA-066), as settings of this module: one key per rule,
 * each a limit set at four levels, the deployment (its environment), the organization, each group (W16) and the
 * person, so that the configuration service's layers, locks, versions, history and explanation serve them unchanged.
 * A level only narrows what the one above leaves open, and a person in several groups gets the strictest of them.
 *
 * W16 declares them so that an organization's and a group's administrators can set them; the agent that obeys them,
 * its gate before every call (WSA-065) and `copilot.policy.*` come with WA1 and WA2, which may add rules and refine
 * these. A choice lists its options from the loosest to the strictest.
 */

const rule = { version: 1, scopes: ["organization", "group", "user"], narrows: true, effect: "live" } satisfies Partial<ServerConfigDefinition>;
/** Allowed, asked first, or forbidden: for a kind of act, or for speaking for the person somewhere. */
const decision = {
  type: "enum", options: ["allowed", "ask", "forbidden"], optionLabels: { allowed: "Allowed", ask: "Ask first", forbidden: "Forbidden" },
} satisfies Partial<ServerConfigDefinition>;

/** The apps an agent may use, by module: the default lists every app the suite plans, and a level shortens it. */
const apps = ["drive", "office", "chat", "mail", "calendar", "todos", "contacts", "meet", "sites", "automation"];
/** The routines of WSA-020 and after, each on by default. */
const routines = ["reminders", "calendar", "preparing", "meetings", "reports", "followUp"];

export const agentRules: ServerConfigDefinition[] = [
  {
    ...rule, key: "copilot.agent.autonomy", type: "enum", options: ["othersByRules", "forMe", "suggest"], default: "forMe",
    optionLabels: { othersByRules: "For me and others, by my rules", forMe: "For me", suggest: "Suggest" },
    label: "Autonomy", description: "How far the agent acts without asking (WSA-011): only suggesting, acting on what affects its person alone, or also toward others by its person's rules.",
  },
  {
    ...rule, key: "copilot.agent.proactive", type: "boolean", default: true,
    label: "Proactive mode", description: "Whether the agent works on its own, on a schedule and when things happen (WSA-010), and not only when its person asks.",
  },
  {
    ...rule, key: "copilot.agent.routines", type: "list", default: routines,
    label: "Routines allowed", description: "The routines the agent may run: reminders, calendar, preparing, meetings, reports, followUp.",
  },
  {
    ...rule, key: "copilot.agent.apps.read", type: "list", default: apps,
    label: "Apps it may read", description: "The apps whose content the agent may read for its person, by module: drive, office, chat, mail, calendar, todos, contacts, meet, sites, automation.",
  },
  {
    ...rule, key: "copilot.agent.apps.change", type: "list", default: apps,
    label: "Apps it may change", description: "The apps in which the agent may change things for its person. An app it may not read, it does not change either.",
  },
  { ...rule, ...decision, key: "copilot.agent.acts.read", default: "allowed", label: "Reading", description: "Capabilities that only read (effect none)." },
  { ...rule, ...decision, key: "copilot.agent.acts.write", default: "allowed", label: "Changing things", description: "Capabilities that change something in the workspace (effect write)." },
  { ...rule, ...decision, key: "copilot.agent.acts.external", default: "ask", label: "Acts that leave the workspace", description: "Capabilities that reach beyond the workspace, such as mail to an outside address (effect external)." },
  { ...rule, ...decision, key: "copilot.agent.acts.destructive", default: "ask", label: "Acts that cannot be undone", description: "Capabilities that delete or cannot be undone (effect destructive)." },
  {
    ...rule, key: "copilot.agent.toward", type: "enum", options: ["outside", "organization", "own"], default: "organization",
    optionLabels: { outside: "Also people outside", organization: "People of the organization", own: "Only its person's own things" },
    label: "Toward whom", description: "Whom the agent's acts may reach: only its person's own things, people of the organization, or also people outside it.",
  },
  { ...rule, ...decision, key: "copilot.agent.speaks.chat", default: "ask", label: "Writing in Chat for its person", description: "Posting messages in Chat as its person's agent." },
  { ...rule, ...decision, key: "copilot.agent.speaks.mail", default: "ask", label: "Sending mail for its person", description: "Sending mail as its person's agent." },
  { ...rule, ...decision, key: "copilot.agent.speaks.invitations", default: "ask", label: "Sending invitations for its person", description: "Inviting people to events and meetings for its person." },
  { ...rule, ...decision, key: "copilot.agent.speaks.comments", default: "ask", label: "Commenting for its person", description: "Writing comments in documents for its person." },
  { ...rule, ...decision, key: "copilot.agent.flows.run", default: "ask", label: "Running flows", description: "Running a flow its person set up, when the agent judges it is time (WSA-034)." },
  { ...rule, ...decision, key: "copilot.agent.flows.propose", default: "allowed", label: "Proposing flows", description: "Proposing a new flow to its person." },
  {
    ...rule, key: "copilot.agent.dailyBudget", type: "number", minimum: 0,
    label: "Daily budget", description: "The most the agent spends on models in a day, in the currency of the models' prices (WSA-015). Not set, the models module's budgets alone apply.",
  },
  { ...rule, key: "copilot.agent.memory", type: "boolean", default: true, label: "Memory", description: "Whether the agent keeps notes on its person's work and preferences (WSA-004)." },
  {
    // Google keeps Gemini Apps activity for 18 months unless the person chooses otherwise; the same here, in days.
    ...rule, key: "copilot.agent.memoryDays", type: "integer", minimum: 0, default: 548,
    label: "Memory kept for", description: "How many days the agent keeps a note before forgetting it. 548 days is Google's default of 18 months for Gemini Apps activity.",
  },
];
