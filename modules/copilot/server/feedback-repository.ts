import type {
  ChatPlatformOutputLink,
  FeedbackEvalCandidateState,
  FeedbackRecord,
  FeedbackRequest,
  FeedbackRequestPrompt,
  FeedbackRequestStatus,
  FeedbackRequestTargetKind,
  FeedbackUserPreferences,
  FeedbackVerdict,
  RegisteredAiOutput,
} from "@open-workspace/core/ai-feedback";
import { token } from "@open-workspace/server-core/module";

/*
 * Persistence contract for BP69 (Supplementary Requirement X: Feedback on Every AI Output, migrations 690-693).
 * Implemented on both SQLite and PostgreSQL in `platform/database`, and in-memory for unit tests.
 */

export interface FeedbackListFilter {
  userId?: string;
  outputId?: string;
  skillId?: string;
  taskId?: string;
  releaseId?: string;
  departmentId?: string;
  requestId?: string;
  verdict?: FeedbackVerdict;
  evalCandidateState?: FeedbackEvalCandidateState;
  explicitOnly?: boolean;
  from?: number;
  to?: number;
  limit?: number;
}

export interface FeedbackRequestListFilter {
  status?: FeedbackRequestStatus;
  targetKind?: FeedbackRequestTargetKind;
  targetId?: string;
  limit?: number;
}

export interface ClaimPromptCandidate {
  requestId: string;
  maxPerPerson: number;
}

export interface ClaimPromptInput {
  promptId: string;
  userId: string;
  outputId: string;
  dayStart: number;
  dayEnd: number;
  dailyCap: number;
  candidates: readonly ClaimPromptCandidate[];
  now: number;
}

export type ClaimPromptResult =
  | { outcome: "claimed"; prompt: FeedbackRequestPrompt }
  | { outcome: "existing_shown"; prompt: FeedbackRequestPrompt }
  | { outcome: "already_prompted" }
  | { outcome: "daily_limit" }
  | { outcome: "no_eligible_candidate" };

export interface AiFeedbackStore {
  insertFeedback(record: FeedbackRecord): Promise<void>;
  getFeedback(workspace: string, id: string): Promise<FeedbackRecord | undefined>;
  listFeedback(workspace: string, filter?: FeedbackListFilter): Promise<FeedbackRecord[]>;
  updateFeedback(record: FeedbackRecord): Promise<void>;
  deleteFeedback(workspace: string, id: string): Promise<boolean>;
  deleteFeedbackByUser(workspace: string, userId: string): Promise<number>;
  hasFeedbackForOutput(workspace: string, userId: string, outputId: string): Promise<boolean>;

  putRequest(request: FeedbackRequest): Promise<void>;
  getRequest(workspace: string, id: string): Promise<FeedbackRequest | undefined>;
  listRequests(workspace: string, filter?: FeedbackRequestListFilter): Promise<FeedbackRequest[]>;
  /** Atomically transitions an active request whose `endsAt <= now` to `"ended"`. Returns true ONLY on the winning transition. */
  expireRequestIfActive(workspace: string, id: string, now: number): Promise<boolean>;

  putPrompt(prompt: FeedbackRequestPrompt): Promise<void>;
  getPrompt(workspace: string, id: string): Promise<FeedbackRequestPrompt | undefined>;
  findPrompt(workspace: string, requestId: string, userId: string, outputId: string): Promise<FeedbackRequestPrompt | undefined>;
  listPromptsForUser(workspace: string, userId: string, filter?: { requestId?: string; from?: number; to?: number }): Promise<FeedbackRequestPrompt[]>;
  /** Atomically checks existing output prompt, global daily cap, and per-request maxPerPerson before inserting a shown prompt. */
  claimPromptAtomically(workspace: string, input: ClaimPromptInput): Promise<ClaimPromptResult>;
  deletePromptsByUser(workspace: string, userId: string): Promise<number>;
  clearPromptsForOutput(workspace: string, userId: string, outputId: string): Promise<number>;

  getUserPreferences(workspace: string, userId: string): Promise<FeedbackUserPreferences | undefined>;
  putUserPreferences(prefs: FeedbackUserPreferences): Promise<void>;
  deleteUserPreferences(workspace: string, userId: string): Promise<boolean>;

  putOutput(output: RegisteredAiOutput): Promise<void>;
  getOutput(workspace: string, outputId: string): Promise<RegisteredAiOutput | undefined>;
  listOutputsByCorrelation(workspace: string, correlationId: string): Promise<RegisteredAiOutput[]>;
  deleteOutputsByUser(workspace: string, userId: string): Promise<number>;

  putChatPlatformLink(link: ChatPlatformOutputLink): Promise<void>;
  getChatPlatformLink(
    workspace: string,
    installationId: string,
    conversation: string,
    platformMessageId: string,
  ): Promise<ChatPlatformOutputLink | undefined>;
}

export interface AiFeedbackRepository extends AiFeedbackStore {
  atomically<T>(work: (store: AiFeedbackStore) => Promise<T>): Promise<T>;
}

export const AI_FEEDBACK_REPOSITORY = token<AiFeedbackRepository>(
  "copilot.ai-feedback.repository",
  "where AI output feedback records, feedback requests, prompt tracking, user preferences, registered outputs, and chat-platform links are kept",
);

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory AiFeedbackRepository for unit tests that run without SQLite or PostgreSQL. */
export function memoryAiFeedback(): AiFeedbackRepository {
  const feedback = new Map<string, FeedbackRecord>();
  const requests = new Map<string, FeedbackRequest>();
  const prompts = new Map<string, FeedbackRequestPrompt>();
  const prefs = new Map<string, FeedbackUserPreferences>();
  const outputs = new Map<string, RegisteredAiOutput>();
  const chatLinks = new Map<string, ChatPlatformOutputLink>();

  const scopedKey = (w: string, id: string) => `${w}\0${id}`;
  const chatLinkKey = (w: string, i: string, c: string, m: string) => `${w}\0${i}\0${c}\0${m}`;

  const store: AiFeedbackStore = {
    async insertFeedback(record) {
      feedback.set(scopedKey(record.workspace, record.id), clone(record));
    },
    async getFeedback(workspace, id) {
      const found = feedback.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listFeedback(workspace, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 500));
      return [...feedback.values()]
        .filter((r) => r.workspace === workspace
          && (!filter.userId || r.userId === filter.userId)
          && (!filter.outputId || r.outputId === filter.outputId)
          && (!filter.skillId || r.skillId === filter.skillId)
          && (!filter.taskId || r.taskId === filter.taskId)
          && (!filter.releaseId || r.releaseId === filter.releaseId)
          && (!filter.departmentId || r.departmentId === filter.departmentId)
          && (!filter.requestId || r.requestId === filter.requestId)
          && (!filter.verdict || r.verdict === filter.verdict)
          && (!filter.evalCandidateState || r.evalCandidateState === filter.evalCandidateState)
          && (!filter.explicitOnly || r.verdict !== undefined)
          && (filter.from === undefined || r.createdAt >= filter.from)
          && (filter.to === undefined || r.createdAt <= filter.to))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async updateFeedback(record) {
      feedback.set(scopedKey(record.workspace, record.id), clone(record));
    },
    async deleteFeedback(workspace, id) {
      return feedback.delete(scopedKey(workspace, id));
    },
    async deleteFeedbackByUser(workspace, userId) {
      let deleted = 0;
      for (const [k, row] of feedback) {
        if (row.workspace === workspace && row.userId === userId) {
          feedback.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },
    async hasFeedbackForOutput(workspace, userId, outputId) {
      for (const row of feedback.values()) {
        if (row.workspace === workspace && row.userId === userId && row.outputId === outputId) {
          return true;
        }
      }
      return false;
    },

    async putRequest(request) {
      requests.set(scopedKey(request.workspace, request.id), clone(request));
    },
    async getRequest(workspace, id) {
      const found = requests.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listRequests(workspace, filter = {}) {
      const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
      return [...requests.values()]
        .filter((r) => r.workspace === workspace
          && (!filter.status || r.status === filter.status)
          && (!filter.targetKind || r.targetKind === filter.targetKind)
          && (!filter.targetId || r.targetId === filter.targetId))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async expireRequestIfActive(workspace, id, now) {
      const existing = requests.get(scopedKey(workspace, id));
      if (!existing || existing.status !== "active" || existing.endsAt > now) return false;
      requests.set(scopedKey(workspace, id), { ...existing, status: "ended", updatedAt: now });
      return true;
    },

    async putPrompt(prompt) {
      prompts.set(scopedKey(prompt.workspace, prompt.id), clone(prompt));
    },
    async getPrompt(workspace, id) {
      const found = prompts.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async findPrompt(workspace, requestId, userId, outputId) {
      for (const row of prompts.values()) {
        if (row.workspace === workspace && row.requestId === requestId && row.userId === userId && row.outputId === outputId) {
          return clone(row);
        }
      }
      return undefined;
    },
    async listPromptsForUser(workspace, userId, filter = {}) {
      return [...prompts.values()]
        .filter((p) => p.workspace === workspace
          && p.userId === userId
          && (!filter.requestId || p.requestId === filter.requestId)
          && (filter.from === undefined || p.promptedAt >= filter.from)
          && (filter.to === undefined || p.promptedAt <= filter.to))
        .sort((a, b) => b.promptedAt - a.promptedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async claimPromptAtomically(workspace, input) {
      const userPrompts = [...prompts.values()].filter((p) => p.workspace === workspace && p.userId === input.userId);
      const existingForOutput = userPrompts.find((p) => p.outputId === input.outputId);
      if (existingForOutput) {
        if (existingForOutput.status === "shown") return { outcome: "existing_shown", prompt: clone(existingForOutput) };
        return { outcome: "already_prompted" };
      }
      const todayCount = userPrompts.filter((p) => p.promptedAt >= input.dayStart && p.promptedAt < input.dayEnd).length;
      if (todayCount >= input.dailyCap) return { outcome: "daily_limit" };
      for (const cand of input.candidates) {
        const reqCount = userPrompts.filter((p) => p.requestId === cand.requestId).length;
        if (reqCount >= cand.maxPerPerson) continue;
        const promptRow: FeedbackRequestPrompt = {
          id: input.promptId,
          workspace,
          requestId: cand.requestId,
          userId: input.userId,
          outputId: input.outputId,
          status: "shown",
          promptedAt: input.now,
        };
        prompts.set(scopedKey(workspace, promptRow.id), clone(promptRow));
        return { outcome: "claimed", prompt: clone(promptRow) };
      }
      return { outcome: "no_eligible_candidate" };
    },
    async deletePromptsByUser(workspace, userId) {
      let deleted = 0;
      for (const [k, row] of prompts) {
        if (row.workspace === workspace && row.userId === userId) {
          prompts.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },
    async clearPromptsForOutput(workspace, userId, outputId) {
      let deleted = 0;
      for (const [k, row] of prompts) {
        if (row.workspace === workspace && row.userId === userId && row.outputId === outputId) {
          prompts.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },

    async getUserPreferences(workspace, userId) {
      const found = prefs.get(scopedKey(workspace, userId));
      return found ? clone(found) : undefined;
    },
    async putUserPreferences(value) {
      prefs.set(scopedKey(value.workspace, value.userId), clone(value));
    },
    async deleteUserPreferences(workspace, userId) {
      return prefs.delete(scopedKey(workspace, userId));
    },

    async putOutput(output) {
      outputs.set(scopedKey(output.workspace, output.outputId), clone(output));
    },
    async getOutput(workspace, outputId) {
      const found = outputs.get(scopedKey(workspace, outputId));
      return found ? clone(found) : undefined;
    },
    async listOutputsByCorrelation(workspace, correlationId) {
      return [...outputs.values()]
        .filter((o) => o.workspace === workspace && o.correlationId === correlationId)
        .sort((a, b) => a.createdAt - b.createdAt || a.outputId.localeCompare(b.outputId))
        .map(clone);
    },
    async deleteOutputsByUser(workspace, userId) {
      let deleted = 0;
      for (const [k, row] of outputs) {
        if (row.workspace === workspace && row.recipientUserId === userId) {
          outputs.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },

    async putChatPlatformLink(link) {
      chatLinks.set(chatLinkKey(link.workspace, link.installationId, link.conversation, link.platformMessageId), clone(link));
    },
    async getChatPlatformLink(workspace, installationId, conversation, platformMessageId) {
      const found = chatLinks.get(chatLinkKey(workspace, installationId, conversation, platformMessageId));
      return found ? clone(found) : undefined;
    },
  };

  return {
    ...store,
    atomically: (work) => work(store),
  };
}
