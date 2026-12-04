import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  PLACE_MEMORY_TEXT_MAX, placeMemoryCategories, placeMemoryKinds, placeMemorySourceKinds,
} from "@open-workspace/core/place-memory";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  AddPlaceMemoryInput, ClearPlaceMemoryInput, ForgetPlaceMemoryInput, GetPlaceMemoryInput,
  ListPlaceMemoryInput, PlaceMemory, UpdatePlaceMemoryInput,
} from "./place-memory.ts";

/*
 * Capabilities and events for place-scoped memory (AX3; requirements-agent-host, AGH-015, AGH-016).
 * Every input schema is strictly flat (no top-level oneOf/anyOf/allOf) so MCP tools and CLI accept them cleanly.
 * Events never carry note text.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const inPersonChannels = ["http", "mcp", "cli"] as const;
const inPersonReason = "Editing, forgetting, or clearing a place's shared memory is a human host, co-host, or space manager's own act in person.";
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: all, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", audited: true, channels: all, requires: { scopes: ["write"] } } as const;

const placeKindField: JsonSchema = {
  type: "string",
  enum: [...placeMemoryKinds],
  description: "The kind of shared place: meeting_series for a Meet meeting series, or space for a Chat space.",
};
const placeIdField: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 120,
  description: "The id of the meeting series (meet.meeting id) or Chat space (chat.conversation id).",
};
const categoryField: JsonSchema = {
  type: "string",
  enum: [...placeMemoryCategories],
  description: "What kind of remembered item this is: decision, action_item, parked, preference, rule, faq, contact, open_item, or note.",
};
const sourceKindField: JsonSchema = {
  type: "string",
  enum: [...placeMemorySourceKinds],
  description: "Where the remembered fact came from within the place: call, message, minutes, or manual.",
};

const provenanceSchema: JsonSchema = {
  type: "object",
  required: ["sourceKind", "writtenBy", "writtenByKind"],
  properties: {
    sourceKind: sourceKindField,
    sourceId: { type: "string", description: "The call id, message id, or minutes id the note came from, when applicable." },
    writtenBy: { type: "string", description: "User id or agent id that recorded the note." },
    writtenByKind: { type: "string", enum: ["person", "agent"], description: "Whether a person or an appointed agent wrote the note." },
    agentId: { type: "string", description: "Agent account or service account id when written by an appointed agent." },
    delegationId: { type: "string", description: "AX1 delegation id when written by an appointed agent." },
  },
};

const entrySchema: JsonSchema = {
  type: "object",
  required: ["id", "placeKind", "placeId", "category", "text", "provenance", "version", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string", description: "Unique id of the place memory note." },
    placeKind: placeKindField,
    placeId: placeIdField,
    category: categoryField,
    text: { type: "string", description: "The audience-safe text remembered for this place." },
    provenance: provenanceSchema,
    version: { type: "integer", description: "Monotonic version incremented on each edit." },
    createdAt: { type: "number", description: "Creation timestamp in milliseconds since 1970." },
    updatedAt: { type: "number", description: "Last update timestamp in milliseconds since 1970." },
    expiresAt: { type: "number", description: "Optional expiry timestamp in milliseconds since 1970." },
    archivedAt: { type: "number", description: "Optional archive timestamp in milliseconds since 1970." },
  },
};

export const placeMemoryEvents: EventDefinition[] = [
  {
    type: "copilot.place.memory.added",
    version: 1,
    description: "An audience-safe note was added to a meeting series's or Chat space's shared memory. Never carries the note's text.",
    data: {
      type: "object",
      required: ["placeKind", "placeId", "id", "category", "writtenByKind"],
      properties: {
        placeKind: placeKindField,
        placeId: placeIdField,
        id: { type: "string", description: "The added memory note's id." },
        category: categoryField,
        writtenByKind: { type: "string", enum: ["person", "agent"], description: "Whether a person or an appointed agent wrote the note." },
      },
    },
  },
  {
    type: "copilot.place.memory.updated",
    version: 1,
    description: "A note in a meeting series's or Chat space's shared memory was corrected, categorized, or archived by a host or manager. Never carries the note's text.",
    data: {
      type: "object",
      required: ["placeKind", "placeId", "id", "category", "version"],
      properties: {
        placeKind: placeKindField,
        placeId: placeIdField,
        id: { type: "string", description: "The updated memory note's id." },
        category: categoryField,
        version: { type: "integer", description: "The note's new version." },
      },
    },
  },
  {
    type: "copilot.place.memory.forgotten",
    version: 1,
    description: "One note was permanently removed from a meeting series's or Chat space's shared memory by a host or manager.",
    data: {
      type: "object",
      required: ["placeKind", "placeId", "id"],
      properties: {
        placeKind: placeKindField,
        placeId: placeIdField,
        id: { type: "string", description: "The forgotten memory note's id." },
      },
    },
  },
  {
    type: "copilot.place.memory.cleared",
    version: 1,
    description: "All notes (or all notes of one category) were cleared from a meeting series's or Chat space's shared memory by a host or manager.",
    data: {
      type: "object",
      required: ["placeKind", "placeId", "removed"],
      properties: {
        placeKind: placeKindField,
        placeId: placeIdField,
        removed: { type: "integer", description: "How many notes were cleared." },
        category: categoryField,
      },
    },
  },
];

export function placeMemoryCapabilities(placeMemory: PlaceMemory): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"]) => ({ definition, run }) as Capability;
  return [
    define<ListPlaceMemoryInput>({
      ...query,
      id: "copilot.place.memory.list",
      acts: [{ act: "read", resource: "copilot.memory" }],
      description: "Lists the shared memory notes kept for a specific meeting series or Chat space (AGH-015), newest update first. Strictly separate from any person's personal agent memory: readable by admitted space members or meeting hosts, co-hosts, invitees and admitted participants, or by the place's active appointed agent.",
      input: {
        type: "object",
        required: ["placeKind", "placeId"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          category: categoryField,
          includeArchived: { type: "boolean", description: "When true, also includes archived notes. Defaults to false." },
        },
      },
      output: {
        type: "object",
        required: ["placeKind", "placeId", "entries", "canManage"],
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          entries: { type: "array", items: entrySchema, description: "The place's memory notes." },
          canManage: { type: "boolean", description: "Whether the caller may add, edit, forget, or clear notes for this place in person." },
        },
      },
    }, (input, call) => placeMemory.list(call, input)),

    define<GetPlaceMemoryInput>({
      ...query,
      id: "copilot.place.memory.get",
      acts: [{ act: "read", resource: "copilot.memory" }],
      description: "Inspects one shared memory note belonging to a specific meeting series or Chat space by its id, including its category, text, provenance, version and timestamps. Strictly isolated to the requested place and workspace.",
      input: {
        type: "object",
        required: ["placeKind", "placeId", "id"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          id: { type: "string", minLength: 1, maxLength: 100, description: "The id of the place memory note to inspect." },
        },
      },
      output: entrySchema,
    }, (input, call) => placeMemory.get(call, input)),

    define<AddPlaceMemoryInput>({
      ...command,
      id: "copilot.place.memory.add",
      idempotent: false,
      acts: [{ act: "edit", resource: "copilot.memory" }],
      description: "Adds an audience-safe memory note to a meeting series or Chat space with provenance (AGH-015). Callable by the meeting's host, co-hosts, or space's managers, or by the place's active unheld appointed agent. Never writes to personal memory and rejects space messages not readable by every current member.",
      input: {
        type: "object",
        required: ["placeKind", "placeId", "text"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          text: { type: "string", minLength: 1, maxLength: PLACE_MEMORY_TEXT_MAX, description: "The audience-safe fact, decision, rule or open item to remember for this place." },
          category: categoryField,
          sourceKind: sourceKindField,
          sourceId: { type: "string", minLength: 1, maxLength: 120, description: "Optional id of the call, message or minutes within this place that the note came from." },
          expiresAt: { type: "integer", minimum: 1, description: "Optional expiry timestamp in milliseconds since 1970." },
        },
      },
      output: entrySchema,
    }, (input, call) => placeMemory.add(call, input)),

    define<UpdatePlaceMemoryInput>({
      ...command,
      id: "copilot.place.memory.update",
      idempotent: true,
      channels: inPersonChannels,
      leftOut: { automation: inPersonReason },
      acts: [{ act: "edit", resource: "copilot.memory" }],
      description: "Corrects or updates an existing memory note of a meeting series or Chat space: its text, category, archive state, or expiry. Requires a human host, co-host, space manager or administrator in person; appointed agents cannot edit existing place memory notes.",
      input: {
        type: "object",
        required: ["placeKind", "placeId", "id"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          id: { type: "string", minLength: 1, maxLength: 100, description: "The id of the place memory note to update." },
          expectedVersion: { type: "integer", minimum: 1, description: "Optional version read earlier for optimistic concurrency." },
          text: { type: "string", minLength: 1, maxLength: PLACE_MEMORY_TEXT_MAX, description: "Corrected text for the note." },
          category: categoryField,
          archived: { type: "boolean", description: "True to archive the note out of agent context, false to restore it." },
          expiresAt: { type: "integer", minimum: 0, description: "New future expiry timestamp in ms, or 0 to remove expiry." },
        },
      },
      output: entrySchema,
    }, (input, call) => placeMemory.update(call, input)),

    define<ForgetPlaceMemoryInput>({
      ...command,
      id: "copilot.place.memory.forget",
      idempotent: true,
      effect: "destructive",
      channels: inPersonChannels,
      leftOut: { automation: inPersonReason },
      acts: [{ act: "delete", resource: "copilot.memory" }],
      description: "Permanently forgets and deletes one memory note from a meeting series or Chat space so it is immediately removed from future agent context. Requires a human host, co-host, space manager or administrator in person; agents cannot forget place memory.",
      input: {
        type: "object",
        required: ["placeKind", "placeId", "id"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          id: { type: "string", minLength: 1, maxLength: 100, description: "The id of the place memory note to forget permanently." },
        },
      },
      output: {
        type: "object",
        required: ["removed"],
        properties: {
          removed: { type: "boolean", description: "Whether the note existed and was permanently removed." },
        },
      },
    }, (input, call) => placeMemory.forget(call, input)),

    define<ClearPlaceMemoryInput>({
      ...command,
      id: "copilot.place.memory.clear",
      idempotent: true,
      effect: "destructive",
      channels: inPersonChannels,
      leftOut: { automation: inPersonReason },
      acts: [{ act: "delete", resource: "copilot.memory" }],
      description: "Permanently clears all memory notes from a meeting series or Chat space, or all notes of one category when category is specified, immediately removing them from future agent context. Requires a human host, co-host, space manager or administrator in person.",
      input: {
        type: "object",
        required: ["placeKind", "placeId"],
        additionalProperties: false,
        properties: {
          placeKind: placeKindField,
          placeId: placeIdField,
          category: categoryField,
        },
      },
      output: {
        type: "object",
        required: ["removed"],
        properties: {
          removed: { type: "integer", description: "How many memory notes were permanently cleared." },
        },
      },
    }, (input, call) => placeMemory.clear(call, input)),
  ];
}
