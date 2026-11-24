import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { ExecutionContext } from "./context.ts";
import type { ResourceRef } from "./resource.ts";

/**
 * A location inside a particular revision. Document offsets use UTF-16; rows and columns start at zero. A message is
 * found in its conversation, and in its thread when it is a reply: `thread` is the thread's root message.
 */
export type PassageAnchor =
  | { kind: "file" }
  | { kind: "paragraph"; start: number; segmentId?: string }
  | { kind: "cell"; sheetId: string; row: number; column: number }
  | { kind: "slide"; slideId: string; elementId?: string }
  | { kind: "message"; conversation: string; thread?: string };

/** A source-owned key identifies the same passage within this resource when the source is indexed again. */
export interface SourcePassage {
  key: string;
  anchor: PassageAnchor;
  language: string;
  text: string;
}

export interface PassageSnapshot {
  resource: ResourceRef;
  /** A folder, shared drive, conversation or mailbox whose organization indexing switch applies to this resource. */
  places: ResourceRef[];
  revision: string;
  updatedAt: number;
  passages: SourcePassage[];
}

/** An internal module port. Search callers cannot submit passages, choose an indexing identity or invoke this reader. */
export interface PassageSource {
  module: string;
  /** Reads the current indexable revision of a resource; absent, trashed or deleted resources return undefined. */
  read(resource: ResourceRef): Promise<PassageSnapshot | undefined>;
  /** Rechecks these resources for the real caller. Each position contains its current readable revision or undefined.
   * A caller may receive stored text only when its revision still matches.
   */
  readableRevisions(context: ExecutionContext, resources: readonly ResourceRef[]): Promise<readonly (string | undefined)[]>;
}

export interface KnowledgePassage extends Omit<SourcePassage, "key"> {
  id: string;
  resource: ResourceRef;
  revision: string;
  updatedAt: number;
}

export interface KnowledgeSearchInput {
  query: string;
  module?: string;
  type?: string;
  place?: ResourceRef;
  cursor?: string;
  limit?: number;
}

export interface KnowledgeSearchPage { passages: KnowledgePassage[]; nextCursor?: string }
export interface PassageGetInput { id: string }

const nonempty = { type: "string", minLength: 1 } as const;
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const resource = object({
  workspace: nonempty, type: nonempty, id: nonempty, source: object({ connection: nonempty, id: nonempty }),
}, ["workspace", "type", "id"]);

export const passageAnchorSchema: JsonSchema = { oneOf: [
  object({ kind: { const: "file" } }),
  object({ kind: { const: "paragraph" }, start: offset, segmentId: nonempty }, ["kind", "start"]),
  object({ kind: { const: "cell" }, sheetId: nonempty, row: offset, column: offset }),
  object({ kind: { const: "slide" }, slideId: nonempty, elementId: nonempty }, ["kind", "slideId"]),
  object({ kind: { const: "message" }, conversation: nonempty, thread: nonempty }, ["kind", "conversation"]),
] };

export const knowledgePassageSchema = object({
  id: nonempty, resource, anchor: passageAnchorSchema, revision: nonempty, language: nonempty, text: nonempty, updatedAt: offset,
});

const query = {
  version: 1, module: "knowledge", kind: "query", effect: "none", execution: "inline", idempotent: true,
  requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli", "automation"],
} as const;

export const knowledgeCapabilities = {
  search: {
    ...query, id: "knowledge.search", openWorld: true,
    description: "Searches the caller’s organization for currently readable passages and returns their source revisions and locations. An allowed embedding model can contribute to ranking.",
    input: object({ query: { ...nonempty, maxLength: 2000 }, module: nonempty, type: nonempty, place: resource,
      limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: nonempty }, ["query"]),
    output: object({ passages: { type: "array", items: knowledgePassageSchema }, nextCursor: nonempty }, ["passages"]),
  },
  get: {
    ...query, id: "knowledge.passage.get", openWorld: false,
    description: "Reads one passage at its source location after checking the caller’s current access and the source revision.",
    input: object({ id: nonempty }), output: knowledgePassageSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const knowledgeEmbeddingUse = "knowledge.embedding";

/** An administration target always uses the authenticated organization. */
export interface IndexingTarget { module: string; place?: ResourceRef }
export interface IndexingState { enabled: boolean; effective: boolean; version: number }
export interface IndexingModule { module: string; placeTypes: string[] }

export const indexingTargetProperties = { module: nonempty, place: resource };
export const indexingStateSchema = object({ enabled: { type: "boolean" }, effective: { type: "boolean" }, version: offset });
