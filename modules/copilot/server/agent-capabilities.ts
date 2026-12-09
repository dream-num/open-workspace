import { agentOwnerBadgeSchema } from "@open-workspace/core/agent-face";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  AGENT_NAME_MAX, AGENT_NOTE_MAX, agentPersonaIds, agentProfileChanged, agentShapes, actDecisions, faceMoods, faceStates, type AgentChange, type AgentFace,
  type FaceMood, type FaceState,
} from "@open-workspace/copilot-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { STILL_MAX, STILL_MIN } from "./face.ts";
import { AGENT_RESOURCE } from "./work-capabilities.ts";
import type { Policy } from "./policy.ts";
import type { Agents } from "./workspace-agent.ts";

/*
 * The Workspace Agent's capabilities (WA1; WSA-040): its person reads and changes it, its rules and its memory, over
 * HTTP, MCP, the command line and flows by the same implementation as the page; administrators list the organization's
 * agents. The rules of the levels above the person are settings, changed with admin.setting.change at the
 * organization's or a group's scope, where the configuration service keeps their locks and history.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: all, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: all, requires: { scopes: ["write"] } } as const;
const ownChoice = "An agent's name, face, rules and memory are its person's own choices, made by them or an assistant they use, not a step of a flow that runs later.";

const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "A color as #rrggbb." };
const face: JsonSchema = {
  type: "object", required: ["shape", "color", "eyes"], additionalProperties: false, description: "The agent's face: an object with eyes, drawn by Open Bot Avatar.",
  properties: { shape: { type: "string", enum: [...agentShapes], description: "The shape, out of the workspace's set." }, color: { ...color, description: "The body's color." }, eyes: { ...color, description: "The eyes' color." } },
};
const agent: JsonSchema = {
  type: "object", required: ["id", "person", "name", "label", "persona", "face", "firstFace", "state", "version", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string", description: "The agent's account." }, person: { type: "string", description: "The member it acts for." }, name: { type: "string" },
    label: { type: "string", description: "How it is shown everywhere: its name, then whose agent it is." },
    persona: { type: "string", enum: agentPersonaIds, description: "How it writes. A persona grants nothing." }, face,
    owner: agentOwnerBadgeSchema,
    firstFace: { ...face, description: "Its first face, picked from its id, which a reset goes back to." },
    state: { type: "string", enum: ["active", "suspended"], description: "Suspended while its person is not an active member: it does nothing then." },
    version: { type: "integer" }, createdAt: { type: "number" }, updatedAt: { type: "number" },
  },
};
const level = { type: "string", enum: ["default", "deployment", "organization", "group", "person"], description: "Who set it." };
const lock: JsonSchema = { type: "object", required: ["level", "reason"], properties: { level, reason: { type: "string" } }, description: "Locked by a level above the person, with why." };
const value = { type: ["string", "boolean"], description: "The rule's value." };
const rule: JsonSchema = {
  type: "object", required: ["key", "options", "value", "level", "version", "choices"],
  properties: {
    key: { type: "string", description: "The setting that holds the rule, such as copilot.agentAppDrive." }, options: { type: "array", items: { type: "string" }, description: "Its values, strictest first." },
    value, level, groups: { type: "array", items: { type: "string" }, description: "The groups whose rule is in effect." }, locked: lock,
    own: { ...value, description: "The person's own value, when they set one." }, version: { type: "integer", description: "The version of the person's own value, to save against." },
    choices: { type: "array", items: { type: "object", required: ["value", "available"], properties: { value, available: { type: "boolean" }, reason: { type: "string", description: "Why the person may not choose it." } } } },
    overridden: { type: "boolean", description: "The person's own value is not the one in effect: a level above holds it." },
  },
};
const explanation: JsonSchema = {
  type: "object", required: ["capability", "module", "effect", "installed", "decision", "rule", "because", "rules"],
  properties: {
    capability: { type: "string" }, module: { type: "string" }, effect: { type: "string", enum: ["none", "write", "external", "destructive"] },
    installed: { type: "boolean", description: "Whether the capability is installed here; one that is not is explained from what the rules know of it." },
    decision: { type: "string", enum: [...actDecisions], description: "allowed: the agent calls it; ask: it asks its person first; forbidden: it does not call it." },
    rule: { type: "object", required: ["key", "value", "level"], properties: { key: { type: "string" }, value, level, groups: { type: "array", items: { type: "string" } }, locked: lock }, description: "The rule that decided." },
    because: { type: "string" },
    rules: { type: "array", items: { type: "object", required: ["key", "value", "level", "decision"], properties: { key: { type: "string" }, value, level, decision: { type: "string", enum: [...actDecisions] } } } },
  },
};
const note: JsonSchema = { type: "object", required: ["id", "text", "createdAt", "updatedAt"], properties: { id: { type: "string" }, text: { type: "string" }, createdAt: { type: "number" }, updatedAt: { type: "number" } } };

export const agentEvents: EventDefinition[] = [
  {
    type: "copilot.agent.created", version: 1, description: "A person's Workspace Agent was made, at their first use, with a name, a persona and a face of its own.",
    data: { type: "object", required: ["agent", "name"], properties: { agent: { type: "string", description: "The agent's account." }, name: { type: "string" } } },
  },
  {
    type: agentProfileChanged, version: 1, resource: AGENT_RESOURCE, description: "A person changed their agent's name, persona or face. Its owner may reread copilot.agent.get.",
    data: { type: "object", required: ["agent", "changed"], properties: { agent: { type: "string" }, changed: { type: "array", items: { type: "string", enum: ["name", "persona", "face"] } } } },
  },
  {
    type: "copilot.memory.changed", version: 1, description: "A note of an agent's memory was added, corrected or removed, or all were cleared, by its person. The data names the note, never its text.",
    data: { type: "object", required: ["agent", "change"], properties: { agent: { type: "string" }, note: { type: "string" }, change: { type: "string", enum: ["added", "corrected", "removed", "cleared"] } } },
  },
  {
    type: "copilot.policy.changed", version: 1, description: "A rule of people's agents changed at a level: the organization's, a group's or a person's own. It applies from the next call, also inside a run that is going.",
    data: { type: "object", required: ["scope", "rules"], properties: { scope: { type: "string", enum: ["organization", "department", "group", "person"] }, rules: { type: "array", items: { type: "string" } }, user: { type: "string", description: "Whose rules, for a person's." } } },
  },
];

export function agentCapabilities({ agents, policy }: { agents: Agents; policy: Policy }): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], resources?: Capability<Input>["resources"]) => ({ definition, run, resources }) as Capability;
  return [
    define({
      ...query, id: "copilot.agent.get", acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Reads the caller's Workspace Agent: its account's id, its name and how it is shown (\"Mochi · Ada's agent\"), its persona, its face (a shape of the workspace's set with a body color and an eyes' color) and its first face, and whether it is active. The agent is made at its person's first use, so the first read makes it, with a name from the person's language's list that no member goes by and a face picked from its id.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: agent,
    }, (_input, call) => agents.get(call), (_input, call) => agents.delegatedResource(call, "read")),

    define<AgentChange>({
      ...command, id: "copilot.agent.update", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "edit", resource: "copilot.agent" }],
      description: "Changes the caller's Workspace Agent: its name (never a member's), its persona, or its face, given whole as a shape of the set with two colors; a reset gives the first face back, a draw at random gives any face of the set. No picture can be uploaded and no face taken from elsewhere. Saved against the version it was read at; answers with the agent.",
      input: {
        type: "object", required: ["expectedVersion"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: AGENT_NAME_MAX }, persona: { type: "string", enum: agentPersonaIds }, face,
          expectedVersion: { type: "integer", minimum: 1, description: "The version copilot.agent.get answered." },
        },
      },
      output: agent,
    }, (input, call) => agents.update(call, input), (_input, call) => agents.delegatedResource(call, "edit")),

    define<{ face?: AgentFace; state?: FaceState; mood?: FaceMood; size?: number }>({
      ...query, id: "copilot.agent.face", acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Draws the caller's Workspace Agent's face still, as one SVG, by the same package the page moves it with (Open Bot Avatar): for mail, notifications, exports and clients where nothing moves. Its own face, or a face of the set given to see it before keeping it; in one of the six states and a mood; named by the agent's label. A suspended agent is drawn at rest. The SVG holds no script and no link.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          face: { ...face, description: "A face of the set to draw instead of the agent's own; nothing is kept." },
          state: { type: "string", enum: [...faceStates], description: "What the agent is doing: idle unless given." },
          mood: { type: "string", enum: [...faceMoods], description: "How it feels: neutral unless given." },
          size: { type: "integer", minimum: STILL_MIN, maximum: STILL_MAX, description: "Its width and height in pixels; left out, the SVG takes the size of where it is put." },
        },
      },
      output: {
        type: "object", required: ["face", "state", "mood", "label", "svg"],
        properties: {
          face, state: { type: "string", enum: [...faceStates] }, mood: { type: "string", enum: [...faceMoods] },
          label: { type: "string", description: "The agent's label, which names the picture." },
          svg: { type: "string", description: "The face as one SVG document, 100 by 100 units, role img with the label as its name." },
        },
      },
    }, (input, call) => agents.face(call, input), (_input, call) => agents.delegatedResource(call, "read")),

    define({
      ...query, id: "copilot.agent.list", administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
      acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Lists the organization's Workspace Agents for its administrators: each with its name and label, its person, its persona and face, and whether it is active or suspended because its person is not an active member.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: agent },
    }, (_input, call) => agents.list(call)),

    define({
      ...query, id: "copilot.policy.get", acts: [{ act: "read", resource: "copilot.policy" }],
      description: "Reads every rule of the caller's agent in effect (decision 0042): its autonomy, proactive mode, memory, each kind of act by effect, mail outside the organization, speaking in Chat, mail, invitations and comments, and each app. Each rule says its value, the level that set it (default, deployment, organization, group or person), whether a level above locked it and why, the caller's own value with its version, and which values the caller may still choose, with the reason for each they may not.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: rule },
    }, (_input, call) => policy.rules(call)),

    define<{ key: string; value: ConfigValue | null; expectedVersion: number }>({
      ...command, id: "copilot.policy.update", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "set_policy", resource: "copilot.policy" }],
      description: "Sets the caller's own value of one rule of their agent, within what the deployment, the organization and their groups leave open: never looser than a level above and never a rule a level above locked; null gives the rule back to the levels above. It applies from the agent's next call, also inside a run that is going. Answers the rule as copilot.policy.get shows it. The organization's and groups' rules are settings changed with admin.setting.change.",
      input: {
        type: "object", required: ["key", "value", "expectedVersion"], additionalProperties: false,
        properties: {
          key: { type: "string", pattern: "^copilot\\.agent[A-Za-z]+$", description: "The rule's setting, as copilot.policy.get lists it." },
          value: { type: ["string", "boolean", "null"], description: "One of the rule's values, or null for the levels above." },
          expectedVersion: { type: "integer", minimum: 0, description: "The version of the caller's own value, as copilot.policy.get answered; 0 when they had none." },
        },
      },
      output: rule,
    }, ({ key, value: chosen, expectedVersion }, call) => policy.change(call, key, chosen, expectedVersion)),

    define<{ capability: string }>({
      ...query, id: "copilot.policy.explain", acts: [{ act: "read", resource: "copilot.policy" }],
      description: "Says what the caller's agent may do with one capability and why (WSA-064): allowed, ask its person first, or forbidden, with the rule that decided, its value, the level and setting it comes from and its lock, and every rule that applies. A capability not installed here is explained from what the rules know of it, as mail.message.send is before Mail is.",
      input: { type: "object", required: ["capability"], additionalProperties: false, properties: { capability: { type: "string", pattern: "^[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*){2,}$", description: "The capability's id, such as mail.message.send." } } },
      output: explanation,
    }, ({ capability }, call) => policy.explain(call, capability)),

    define({
      ...query, id: "copilot.memory.list", acts: [{ act: "read", resource: "copilot.memory" }],
      description: "Lists the notes the caller's agent keeps on their work and preferences (WSA-004), the latest change first: theirs to read, correct and clear, shared with no other agent and used to train nothing.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: note },
    }, (_input, call) => agents.notes(call)),

    define<{ id?: string; text: string }>({
      ...command, id: "copilot.memory.save", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "edit", resource: "copilot.memory" }],
      description: "Adds a note to the caller's agent's memory, or corrects one when its id is given. Refused where the rules keep no memory. Answers with the note.",
      input: { type: "object", required: ["text"], additionalProperties: false, properties: { id: { type: "string", maxLength: 100, description: "The note to correct." }, text: { type: "string", minLength: 1, maxLength: AGENT_NOTE_MAX } } },
      output: note,
    }, (input, call) => agents.saveNote(call, input)),

    define<{ id?: string }>({
      ...command, id: "copilot.memory.remove", idempotent: true, effect: "destructive", channels: ["http", "mcp", "cli"], leftOut: { automation: ownChoice },
      acts: [{ act: "delete", resource: "copilot.memory" }],
      description: "Removes one note of the caller's agent's memory for good, or clears all of them when no id is given. Answers how many were removed.",
      input: { type: "object", additionalProperties: false, properties: { id: { type: "string", maxLength: 100, description: "The note to remove; left out, all are." } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "integer" } } },
    }, async ({ id }, call) => ({ removed: await agents.removeNotes(call, id) })),
  ];
}
