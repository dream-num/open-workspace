import type { ActShown, RequestApprovalVote, RequestKind, RequestPlan, RequestResource, RequestState } from "@open-workspace/core/request";

/*
 * Where requests are kept (AP3; decision 0069, item 5): in the workspace database, both kinds, beside the tasks that
 * wait for them. A request keeps its whole route as keys of deciders (core/request.ts) and the stage in turn; the
 * deciders of that stage are kept beside it, so that "what may I decide" is one read of the organization's waiting requests.
 *
 * The repository joins a transaction it is called in, whichever repository began it.
 */

export interface RequestRecord {
  id: string;
  workspace: string;
  kind: RequestKind;
  state: RequestState;
  /**
   * What makes two askings the same asking: while a request with a key waits, asking again with it answers that
   * request. A confirmation's key holds who asks, through which grant, and the act's fingerprint.
   */
  key: string;
  asker: { id: string; name: string; kind: string };
  /** The app the asking came through, with the grant it holds for its person; a person's own agent as `agent:<id>`, with none. */
  app?: { client: string; name: string; grant: string };
  capability?: string;
  description?: string;
  action?: string;
  resource?: RequestResource;
  shown?: ActShown;
  /** For a confirmation: the act's input, when it is short enough to read. */
  input?: Record<string, unknown>;
  /** A complete displayable input is required to approve this act, even if its module is later disabled. */
  requiresReviewInput?: boolean;
  /** For a plan: its acts as its administrator reviews them. Their fingerprints are in `payload`. */
  plan?: RequestPlan;
  rule?: { key: string; level: string };
  message?: string;
  /** The SHA-256 of the act's canonical text, for a confirmation and an exception (AGP-031). */
  fingerprint?: string;
  /** Every stage's deciders, as keys, the first stage first. */
  route: string[][];
  stage: number;
  /** Number of distinct eligible approvers required before the request is approved (omitted or 1 for single-approver requests). */
  requiredApprovals?: number;
  /** Distinct eligible approvers who have approved this request so far. */
  approvals?: RequestApprovalVote[];
  /** How long each stage lasts, in milliseconds: the request's life when it was made. */
  lifeMs: number;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: { id: string; name: string; taskReview?: string };
  reason?: string;
  usedAt?: number;
  /** The task that waits for the decision. */
  task?: string;
  /** What whoever answers an approval needs to do it, such as the role a request for access gives. Never shown. */
  payload?: unknown;
}

export interface RequestFilter {
  workspace: string;
  ids?: string[];
  /** Only the requests this identity made. */
  asker?: string;
  /** Only waiting requests whose stage in turn names one of these deciders. */
  deciders?: string[];
  /** Approvals and declines made by this person, most recent decision first. */
  decidedBy?: string;
  states?: RequestState[];
  before?: { createdAt: number; id: string };
  limit: number;
}

export interface RequestRepository {
  /** Adds a request. When one with its key waits in the organization, answers that one instead. */
  add(request: RequestRecord, reviewInput?: Record<string, unknown>): Promise<RequestRecord>;
  /** The full displayable input, kept apart from rows scanned for a list or a notification. */
  reviewInput(id: string): Promise<Record<string, unknown> | undefined>;
  get(id: string): Promise<RequestRecord | undefined>;
  /** The newest request made with a key, whatever its state. */
  latest(workspace: string, key: string): Promise<RequestRecord | undefined>;
  /** Newest first. */
  list(filter: RequestFilter): Promise<RequestRecord[]>;
  /** Ends a waiting request. Answers it as it is after, or `undefined` when it no longer waited. */
  end(id: string, end: { state: Exclude<RequestState, "waiting">; at: number; by?: RequestRecord["decidedBy"]; reason?: string }): Promise<RequestRecord | undefined>;
  /**
   * Atomically appends an approval vote to a waiting request only when `vote.id` has not already approved it.
   * Returns the updated record, or `undefined` when the request is no longer waiting or `vote.id` already voted.
   */
  recordApproval(id: string, vote: RequestApprovalVote): Promise<RequestRecord | undefined>;
  /** Moves a waiting request from `from` to its next stage, until `expiresAt`. Answers whether it did. */
  advance(id: string, from: number, expiresAt: number): Promise<boolean>;
  /** Marks an approved request's act as run. Answers whether this call marked it: the act runs once. */
  use(id: string, at: number): Promise<boolean>;
  /** Waiting requests whose stage ended at `now`, the oldest first. */
  expired(now: number, limit: number): Promise<RequestRecord[]>;
  /** Requests decided since a time that a task waits for, for the worker to wake a task a decision missed. */
  decidedSince(since: number, limit: number): Promise<RequestRecord[]>;
  /** Forgets requests that ended before a time. */
  purge(endedBefore: number): Promise<void>;
  atomically<T>(change: (store: RequestRepository) => Promise<T>): Promise<T>;
}

/** The deciders in turn. */
export const decidersNow = (request: Pick<RequestRecord, "route" | "stage">) => request.route[request.stage] ?? [];
