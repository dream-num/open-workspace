import { administrationLeftOut, type Availability, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { passageAnchorSchema, passageFields, type PassageField } from "@open-workspace/core/knowledge";
import { officePassages } from "../knowledge.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { officeReviewCapabilities as ids, worktreeStates, type DocumentReviewUpdate } from "@open-workspace/core/office-review";
import { worktreeStorageSummarySchema } from "@open-workspace/core/pending-changes";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { reviewLimits } from "./engine.ts";
import { reviewEvents, type DocumentReviews } from "./service.ts";

/*
 * "Agent changes need review" for the page and for programs (AP5; AGP-050 to AGP-053): one implementation, called by
 * the editor's dialog over HTTP as a program calls it over MCP, the command line or a flow. The setting is read and
 * changed whether or not the organization offers worktrees, so that the page can say why it is off and an owner can
 * always turn it off; the worktrees themselves are offered only where the organization turned them on (WT-02).
 */

const fileEvent = (type: string, description: string, properties: Record<string, unknown>): EventDefinition => ({
  type, version: 1, description, resource: "drive.file", data: { type: "object", required: Object.keys(properties), properties },
});
const worktreeEvent = (type: string, description: string, more: Record<string, unknown> = {}) => fileEvent(type, description, {
  id: { type: "string", description: "The worktree's id." }, file: { type: "string", description: "The document's id." },
  state: { type: "string", enum: [...worktreeStates] }, ...more,
});
export const reviewEventDefinitions: EventDefinition[] = [
  fileEvent(reviewEvents.changed, "Someone who manages a document changed its \"Agent changes need review\" setting or its reviewers. While `enabled` is true, every change an agent, an app or a service account makes to the document's content goes into a worktree.",
    { id: { type: "string", description: "The document's id." }, kind: { type: "string" }, enabled: { type: "boolean" }, reviewers: { type: "array", items: { type: "string" } }, version: { type: "number" } }),
  worktreeEvent(reviewEvents.created, "An agent, an app or a service account made its first change to a document whose agent changes need review: a worktree now holds it, apart from the main document.", { kind: { type: "string" } }),
  worktreeEvent(reviewEvents.submitted, "A worktree was submitted for review. It takes no more changes until a reviewer asks for some."),
  worktreeEvent(reviewEvents.reviewed, "A reviewer approved a submitted worktree or asked for changes, which gives it back to its author.", { decision: { type: "string", enum: ["approved", "changes_requested"] } }),
  worktreeEvent(reviewEvents.merged, "A person merged a worktree into the main document. `revision` is the document's revision afterwards.", { revision: { type: "number" } }),
  worktreeEvent(reviewEvents.discarded, "A worktree was discarded. Nothing of it reached the main document."),
  worktreeEvent(reviewEvents.staleReminded, "A stale unmerged worktree passed its re-sync threshold (default 7 days), was re-evaluated against main, and reminded its owner."),
  worktreeEvent(reviewEvents.staleDiscarded, "A stale unmerged worktree passed its expiry threshold (default 30 days) and was automatically discarded with notice and audit."),
];

const base = { version: 1, module: "office", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
const fileId = { type: "string", description: "The document's id, as drive.file.list gives it." };
const worktreeId = { type: "string", description: "The worktree's id, as office.worktree.list gives it." };
const party = {
  type: "object", required: ["id", "name", "kind"], description: "The acting identity, and the agent or app it came through.",
  properties: {
    id: { type: "string" }, name: { type: "string" }, kind: { type: "string", enum: ["person", "agent", "service", "system"] },
    agent: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    app: { type: "object", properties: { client: { type: "string" }, name: { type: "string" } } },
  },
};
const step = (more: Record<string, unknown> = {}) => ({ type: "object", required: ["by", "at"], properties: { by: party, at: { type: "number" }, ...more } });
const settingSchema = {
  type: "object", required: ["id", "kind", "enabled", "reviewers", "version", "canChange"],
  properties: {
    id: { type: "string" }, kind: { type: "string" },
    enabled: { type: "boolean", description: "On: every agent's change to the document's content goes into a worktree." },
    reviewers: { type: "array", items: { type: "string" }, description: "The ids of the people who may merge besides those who manage the document." },
    version: { type: "number", description: "0 until someone changes the setting." },
    updatedAt: { type: "number" }, updatedBy: { type: "string" },
    canChange: { type: "boolean", description: "Whether the caller may change it: the owner, or whoever manages the document in a shared drive. Never an agent." },
    unattributed: { type: "boolean", description: "True in a deployment without accounts: a program at MCP or the command line is then the one local person, and its changes are not held." },
    limit: {
      type: "object", required: ["code", "reason"], description: "Present when the setting cannot be turned on here.",
      properties: { code: { type: "string", enum: Object.keys(reviewLimits) }, reason: { type: "string" } },
    },
  },
};
const worktreeSchema = {
  type: "object", required: ["id", "file", "state", "baseRevision", "written", "canSubmit", "canMerge", "canPreview", "canDiscard", "canRead"],
  properties: {
    id: { type: "string" }, file: { type: "string" }, state: { type: "string", enum: [...worktreeStates] },
    task: { type: "string", description: "The task its author worked in when it was made." },
    baseRevision: { type: "number", description: "The main document's revision it was branched from." },
    written: step(), submitted: step(),
    reviewed: step({ decision: { type: "string", enum: ["approved", "changes_requested"] }, note: { type: "string" } }),
    merged: step({ revision: { type: "number" } }), discarded: step(),
    pendingChangeId: { type: "string", description: "Linked unified Pending Change id when tracked by Copilot." },
    storageBytes: { type: "integer", minimum: 0, description: "Measured serialized byte size of this draft for BP26 storage quota accounting." },
    lastSyncedAt: { type: "number", description: "Timestamp in milliseconds of the last staleness or sibling re-sync." },
    remindedAt: { type: "number", description: "Timestamp in milliseconds when the owner was reminded of this stale draft." },
    siblingConflict: { type: "boolean", description: "True when merging a sibling worktree caused a conflict with main on this draft." },
    siblingConflictMessage: { type: "string", description: "Conflict message surfaced after a sibling merge or staleness check." },
    editedByPerson: { type: "boolean", description: "True when a person edited this worktree directly before confirming it." },
    canSubmit: { type: "boolean" }, canMerge: { type: "boolean" }, canDiscard: { type: "boolean" },
    canPreview: { type: "boolean", description: "Whether you may see what merging it would make: office.worktree.preview with content." },
    canRead: { type: "boolean", description: "Whether you may read what it holds and join its room at /universer-api/worktrees/<worktree id>: its author, for its own; a person who may edit the document; and the document's owner, its managers and the reviewers its setting names. Anyone else who may read the document sees that the worktree exists and its state, not its content." },
    page: { type: "string", description: "Answered by office.worktree.open: the address, after the workspace's own, of the page where a browser agent works in this worktree. Append ?token= and the access token the agent calls the workspace with, and open it in a browser where the person the agent works for is signed in: the page's live session needs that person's sign-in, while its ticket and every request of its editor carry the token, so its changes are held as the app's. The page takes the token out of its address at once and forgets it once its session is open, but the address as it was opened stays in that browser's own history." },
  },
};
const one = { type: "object" as const, required: ["id", "worktree"], properties: { id: fileId, worktree: worktreeId } };

export interface ReviewToolOptions {
  reviews: DocumentReviews;
  offered(workspace: string): Promise<boolean>;
  /** Whether the Worktree service is there: without it a worktree is read and nothing else. */
  engine: boolean;
}

export function reviewTools({ reviews, offered, engine }: ReviewToolOptions): Capability[] {
  const offeredTo = async (context: ExecutionContext): Promise<Availability> => await offered(context.workspace) ? { state: "ready" } : { state: "not_enabled", reason: reviewLimits.not_offered };
  const working = async (context: ExecutionContext): Promise<Availability> => {
    const answer = await offeredTo(context);
    return answer.state === "ready" && !engine ? { state: "unsupported", reason: reviewLimits.service } : answer;
  };
  const defined = <Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => Promise<unknown>, availability?: Capability["availability"]): Capability =>
    ({ definition, ...(availability ? { availability } : {}), run: (input, context) => run(input as Input, context) });
  /** A worktree is named with its document, which is what a grant names; the two must belong together. */
  const of = async <T extends { file: string }>(input: { id: string }, worktree: Promise<T>) => {
    const found = await worktree;
    if (found.file !== input.id) throw new WorkspaceError("not_found", "That worktree is not this document's. Use office.worktree.list to see the document's.");
    return found;
  };

  return [
    defined<{ id: string }>({
      ...query, id: ids.get, acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads a document's \"Agent changes need review\" setting: whether it is on, who besides the document's managers may merge, and whether you may change it. While it is on, every change an agent, an app or a service account makes to the document's content goes into a worktree, which a person reviews and merges; people keep editing the main document. `limit` says why it cannot be turned on, when it cannot: the organization does not offer worktrees, the file is a PDF, or this server has no Worktree service.",
      input: { type: "object", required: ["id"], properties: { id: fileId } }, output: settingSchema,
    }, ({ id }, context) => reviews.setting(context, id)),

    defined<DocumentReviewUpdate>({
      ...command, id: ids.update, idempotent: true, acts: [{ act: "manage_access", resource: "drive.file", target: "id" }],
      description: "Turns a document's \"Agent changes need review\" on or off, or names its reviewers. Only a person who manages the document may: its owner, or in a shared drive whoever manages the file. Edit access does not include it, and an agent, an app or a service account is always refused, whatever it was granted. Give expectedVersion, the version read with office.review.get. Turning it off keeps the document's worktrees for review; none is merged by that, and a task queued before still writes to a worktree.",
      input: { type: "object", required: ["id", "expectedVersion"], properties: {
        id: fileId, expectedVersion: { type: "integer", minimum: 0, description: "The version the change is made to; 0 for a setting nobody changed yet." },
        enabled: { type: "boolean" },
        reviewers: { type: "array", maxItems: 50, items: { type: "string" }, description: "The ids of the people who may merge besides the document's managers. They still need edit access when they merge." },
      } },
      output: settingSchema,
    }, (input, context) => reviews.update(context, input)),

    defined<{ id: string }>({
      ...query, id: ids.list, acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists a document's worktrees, the newest first: each with its state (written, submitted, merged or discarded), who wrote it and through which agent or app, who submitted, reviewed and merged it, and what you may do to it now. An agent finds here the worktree its changes went into.",
      input: { type: "object", required: ["id"], properties: { id: fileId } }, output: { type: "array", items: worktreeSchema },
    }, ({ id }, context) => reviews.list(context, id), offeredTo),

    defined<{ id: string; worktree: string }>({
      ...query, id: ids.read, acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads one worktree of a document by the document's id and the worktree's: its state, the task it was made in, the main document's revision it was branched from, who wrote, submitted, reviewed, merged or discarded it and through which agent or app, and what you may do to it now. It answers the worktree's state to whoever may read the document; what it holds is read on its own routes, by those `canRead` names.",
      input: one, output: worktreeSchema,
    }, (input, context) => of(input, reviews.read(context, input.worktree)), offeredTo),

    defined<{ id: string; worktree: string; query: string; field?: PassageField; limit?: number; cursor?: string }>({
      ...query, id: ids.search, acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Searches the current content of the selected private worktree using native Office passage locations. Formula text requires field=formula. Only a current reader of that draft can search it. Nothing is added to organization search.",
      input: { type: "object", required: ["id", "worktree", "query"], properties: { id: fileId, worktree: worktreeId,
        query: { type: "string", minLength: 1, maxLength: 2000 }, field: { enum: passageFields },
        limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", maxLength: 80 } } },
      output: { type: "object", required: ["revision", "passages"], properties: { revision: { type: "integer" },
        passages: { type: "array", items: { type: "object", required: ["anchor", "text", "field"], properties: {
          anchor: passageAnchorSchema, text: { type: "string" }, field: { enum: passageFields } } } }, nextCursor: { type: "string" } } },
    }, async ({ id, worktree, query, field, limit = 20, cursor }, context) => {
      const terms = query.normalize("NFKC").toLowerCase().trim().split(/\s+/u);
      if (!terms[0]) throw new WorkspaceError("invalid_input", "Enter a search term.");
      const { kind, snapshot, revision } = await reviews.readDraft(context, id, worktree);
      const offset = cursor?.match(/^(\d+):(\d+)$/u);
      if (cursor && (!offset || Number(offset[1]) !== revision || !Number.isSafeInteger(Number(offset[2])))) {
        throw new WorkspaceError("precondition_failed", "This draft search position has expired. Search again.");
      }
      const start = offset ? Number(offset[2]) : 0;
      const hits = officePassages(kind, snapshot).filter(passage => {
        const actual = passage.field ?? "body";
        if (field ? field !== actual : actual === "formula") return false;
        const text = passage.text.normalize("NFKC").toLowerCase();
        return terms.every(term => text.includes(term));
      });
      return { revision, passages: hits.slice(start, start + limit).map(p => ({ anchor: p.anchor, text: p.text, field: p.field ?? "body" })),
        ...(start + limit < hits.length ? { nextCursor: revision + ":" + (start + limit) } : {}) };
    }, working),

    defined<{ id: string }>({
      ...command, id: ids.open, idempotent: true, acts: [{ act: "write_worktree", resource: "drive.file", target: "id" }],
      description: "Answers your worktree of a document whose agent changes need review, making it from the main document when you have none being written. The document tools do this by themselves at your first change; an agent that edits through a collaboration session calls it first and then opens the worktree's own routes, /universer-api/worktrees/<worktree id>, where its changes are taken. An agent that drives a browser opens `page` instead, with ?token= and its access token after it, in a browser where its person is signed in: an agent in a person's ordinary browser session would otherwise be taken for the person. Refused for a caller whose changes go to the main document.",
      input: { type: "object", required: ["id"], properties: { id: fileId } }, output: worktreeSchema,
    }, ({ id }, context) => reviews.open(context, id), working),

    defined<{ id: string; worktree: string; content?: boolean }>({
      ...query, id: ids.preview, acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Says what merging a submitted worktree would come to now, without merging it: fits, with `behind` true when the main document changed since the worktree was made and its changes would be transformed over those; conflict, with the reason, when they no longer fit; or merged. Answers the main document's revision too, to give to office.worktree.merge as expectedRevision. With content true and when it fits, `content` is the document the merge would make, in the shape its editor saves, so that the reviewer reads the result before merging it. Content is answered only to the document's owner, whoever manages it and the reviewers its setting names, and to the agent that wrote the worktree; `canPreview` on the worktree says whether you are among them, and anyone else who may read the document is refused it.",
      input: { type: "object", required: ["id", "worktree"], properties: {
        id: fileId, worktree: worktreeId,
        content: { type: "boolean", description: "Also answer the document as the merge would make it. It can be large: a whole workbook or presentation." },
      } },
      output: { type: "object", required: ["id", "file", "status", "revision"], properties: {
        id: { type: "string" }, file: { type: "string" }, status: { type: "string", enum: ["fits", "conflict", "merged"] },
        behind: { type: "boolean" }, message: { type: "string" }, revision: { type: "number" },
        content: { type: "object", description: "The document after the merge, as its editor saves it: a workbook's, a document's, a presentation's, a smart table's or a board's data." },
      } },
    }, async (input, context) => { await of(input, reviews.read(context, input.worktree)); return reviews.preview(context, input.worktree, input.content === true); }, working),

    defined<{ id: string; worktree: string }>({
      ...command, id: ids.submit, idempotent: false, acts: [{ act: "write_worktree", resource: "drive.file", target: "id" }],
      description: "Submits a worktree for review: it takes no more changes until a reviewer asks for some. Whoever wrote it submits it, an agent included, or a person who may edit the document. Submitting merges nothing: only a person merges.",
      input: one, output: worktreeSchema,
    }, async (input, context) => { await of(input, reviews.read(context, input.worktree)); return reviews.submit(context, input.worktree); }, working),

    defined<{ id: string; worktree: string; decision: "approved" | "changes_requested"; note?: string }>({
      ...command, id: ids.review, idempotent: false, acts: [{ act: "merge_worktree", resource: "drive.file", target: "id" }],
      description: "Records a reviewer's word on a submitted worktree: approved, or changes_requested, which gives it back to its author to write on. A person who manages the document or one of its reviewers does this, with edit access; an agent never does.",
      input: { type: "object", required: ["id", "worktree", "decision"], properties: {
        id: fileId, worktree: worktreeId, decision: { type: "string", enum: ["approved", "changes_requested"] },
        note: { type: "string", maxLength: 2000, description: "What the author should know." },
      } },
      output: worktreeSchema,
    }, async (input, context) => { await of(input, reviews.read(context, input.worktree)); return reviews.review(context, { id: input.worktree, decision: input.decision, note: input.note }); }, working),

    defined<{ id: string; worktree: string; expectedRevision?: number }>({
      ...command, id: ids.merge, idempotent: false, acts: [{ act: "merge_worktree", resource: "drive.file", target: "id" }],
      description: "Merges a submitted worktree into the main document as it is at that moment. Only a person merges: one who manages the document or one of its reviewers, who must be allowed to edit it then. An agent, an app or a service account is refused, its own worktree included. Changes that no longer fit the document are refused as a conflict and merge nothing. expectedRevision, the main document's revision you looked at, refuses the merge when the document moved since.",
      input: { type: "object", required: ["id", "worktree"], properties: {
        id: fileId, worktree: worktreeId, expectedRevision: { type: "integer", description: "The main document's revision the review was made against." },
      } },
      output: worktreeSchema,
    }, async (input, context) => { await of(input, reviews.read(context, input.worktree)); return reviews.merge(context, { id: input.worktree, expectedRevision: input.expectedRevision }); }, working),

    defined<{ id: string; worktree: string }>({
      ...command, id: ids.discard, idempotent: false, effect: "destructive", acts: [{ act: "write_worktree", resource: "drive.file", target: "id" }],
      description: "Discards a worktree that is being written or was submitted: nothing of it reaches the main document, and it cannot be brought back. Whoever wrote it may, or a person who may merge it.",
      input: one, output: worktreeSchema,
    }, async (input, context) => { await of(input, reviews.read(context, input.worktree)); return reviews.discard(context, input.worktree); }, working),

    defined<{ asOfMs?: number }>({
      version: 1, module: "office", kind: "command", effect: "write", idempotent: true, audited: true, openWorld: false, execution: "inline",
      administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut, requires: { scopes: ["write"] },
      id: ids.sweepStale, acts: [{ act: "edit", resource: "office.worktree" }],
      description: "Runs the worktree staleness sweep across the organization: re-evaluates drafts past the 7-day threshold with a P2 reminder, and discards drafts past the 30-day threshold with notice, audit and retention-safe expiry. For organization administrators.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          asOfMs: { type: "integer", minimum: 0, description: "Optional timestamp in milliseconds to evaluate worktree age against (defaults to current time)." },
        },
      },
      output: {
        type: "object", additionalProperties: false,
        required: ["checked", "resynced", "reminded", "discarded", "remindedIds", "discardedIds"],
        properties: {
          checked: { type: "integer", minimum: 0 },
          resynced: { type: "integer", minimum: 0 },
          reminded: { type: "integer", minimum: 0 },
          discarded: { type: "integer", minimum: 0 },
          remindedIds: { type: "array", items: { type: "string" } },
          discardedIds: { type: "array", items: { type: "string" } },
        },
      },
    }, (input, context) => reviews.sweepStale(context.workspace, input.asOfMs), offeredTo),

    defined<Record<string, never>>({
      version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false, execution: "inline",
      administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut, requires: { scopes: ["read"] },
      id: ids.storage, acts: [{ act: "read", resource: "office.worktree" }],
      description: "Summarizes active Office agent worktree storage usage across the organization: total bytes, active count, stale count, and per-owner breakdown contributing to BP26 pooled storage quotas. For organization administrators.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: worktreeStorageSummarySchema,
    }, (_input, context) => reviews.worktreeStorageSummary(context.workspace), offeredTo),
  ];
}
