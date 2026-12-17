import type {
  ApprovalRequestFilter,
  ApprovalsRepository,
  ApprovalTemplateFilter,
  StoredApprovalAgentDelegation,
  StoredApprovalAwayDelegate,
  StoredApprovalChatCard,
  StoredApprovalComment,
  StoredApprovalRequest,
  StoredApprovalStep,
  StoredApprovalTemplate,
  StoredApprovalTemplateVersion,
} from "./repository.ts";

/* In-memory repository for unit testing `modules/approvals/server` without a database. */

const clone = <T,>(value: T): T => structuredClone(value);

export function memoryApprovals(): ApprovalsRepository {
  const templates = new Map<string, StoredApprovalTemplate>();
  const versions = new Map<string, StoredApprovalTemplateVersion>();
  const requests = new Map<string, StoredApprovalRequest>();
  const steps = new Map<string, StoredApprovalStep>();
  const comments = new Map<string, StoredApprovalComment>();
  const chatCards = new Map<string, StoredApprovalChatCard>();
  const delegates = new Map<string, StoredApprovalAwayDelegate>();
  const agentDelegations = new Map<string, StoredApprovalAgentDelegation>();

  const k = (...parts: (string | number)[]) => parts.join("\0");

  const repo: ApprovalsRepository = {
    async atomically(work) {
      return work(repo);
    },

    async listTemplates(workspaceId, filter: ApprovalTemplateFilter = {}) {
      return [...templates.values()]
        .filter((t) => t.workspaceId === workspaceId)
        .filter((t) => !filter.status || t.status === filter.status)
        .filter((t) => !filter.category || t.category === filter.category)
        .filter((t) => filter.scopeDepartmentId === undefined || t.scopeDepartmentId === filter.scopeDepartmentId)
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getTemplate(workspaceId, id) {
      const found = templates.get(k(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async getTemplateBySlug(workspaceId, slug) {
      const found = [...templates.values()].find((t) => t.workspaceId === workspaceId && t.slug === slug);
      return found ? clone(found) : undefined;
    },
    async putTemplate(template) {
      templates.set(k(template.workspaceId, template.id), clone(template));
    },
    async deleteTemplate(workspaceId, id) {
      const removed = templates.delete(k(workspaceId, id));
      for (const [key, ver] of versions) {
        if (ver.workspaceId === workspaceId && ver.templateId === id) versions.delete(key);
      }
      return removed;
    },

    async listTemplateVersions(workspaceId, templateId) {
      return [...versions.values()]
        .filter((v) => v.workspaceId === workspaceId && v.templateId === templateId)
        .sort((a, b) => b.versionNumber - a.versionNumber)
        .map(clone);
    },
    async getTemplateVersion(workspaceId, templateId, versionNumber) {
      const found = versions.get(k(workspaceId, templateId, versionNumber));
      return found ? clone(found) : undefined;
    },
    async putTemplateVersion(version) {
      const key = k(version.workspaceId, version.templateId, version.versionNumber);
      if (versions.has(key)) {
        throw new Error(`Approval template version ${version.versionNumber} is immutable and cannot be overwritten.`);
      }
      versions.set(key, clone(version));
    },

    async listRequests(workspaceId, filter: ApprovalRequestFilter = {}) {
      const list = [...requests.values()]
        .filter((r) => r.workspaceId === workspaceId)
        .filter((r) => !filter.status || r.status === filter.status)
        .filter((r) => !filter.templateId || r.templateId === filter.templateId)
        .filter((r) => !filter.requesterId || r.requesterId === filter.requesterId)
        .filter((r) => filter.dateFrom === undefined || r.createdAt >= filter.dateFrom)
        .filter((r) => filter.dateTo === undefined || r.createdAt <= filter.dateTo)
        .filter((r) => filter.completedFrom === undefined || (r.completedAt !== null && r.completedAt >= filter.completedFrom))
        .filter((r) => filter.completedBefore === undefined || (r.completedAt !== null && r.completedAt < filter.completedBefore))
        .sort((a, b) => {
          if (filter.completedFrom !== undefined || filter.completedBefore !== undefined) {
            return b.completedAt! - a.completedAt! || a.id.localeCompare(b.id);
          }
          return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
        });
      return list.slice(0, filter.limit ?? 200).map(clone);
    },
    async listRequestsSyncedToBase(workspaceId, baseFileId) {
      return [...requests.values()]
        .filter((r) => {
          if (r.workspaceId !== workspaceId) return false;
          const syncMap = r.resolvedChain?.reportingSync as Record<string, unknown> | undefined;
          return Boolean(syncMap && Object.hasOwn(syncMap, baseFileId));
        })
        .map(clone);
    },
    async getRequest(workspaceId, id) {
      const found = requests.get(k(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async putRequest(request) {
      requests.set(k(request.workspaceId, request.id), clone(request));
    },
    async deleteRequest(workspaceId, id) {
      const removed = requests.delete(k(workspaceId, id));
      for (const [key, step] of steps) {
        if (step.workspaceId === workspaceId && step.requestId === id) steps.delete(key);
      }
      for (const [key, comment] of comments) {
        if (comment.workspaceId === workspaceId && comment.requestId === id) comments.delete(key);
      }
      for (const [key, card] of chatCards) {
        if (card.workspaceId === workspaceId && card.requestId === id) chatCards.delete(key);
      }
      return removed;
    },

    async listSteps(workspaceId, requestId) {
      return [...steps.values()]
        .filter((s) => s.workspaceId === workspaceId && s.requestId === requestId)
        .sort((a, b) => a.stepOrder - b.stepOrder || a.id.localeCompare(b.id))
        .map(clone);
    },
    async listStepsByRequests(workspaceId, requestIds) {
      const set = new Set(requestIds);
      return [...steps.values()]
        .filter((s) => s.workspaceId === workspaceId && set.has(s.requestId))
        .sort((a, b) => a.requestId.localeCompare(b.requestId) || a.stepOrder - b.stepOrder)
        .map(clone);
    },
    async getStep(workspaceId, id) {
      const found = steps.get(k(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async getStepByAp3Request(workspaceId, ap3RequestId) {
      const found = [...steps.values()].find(
        (s) =>
          s.workspaceId === workspaceId &&
          (s.ap3RequestId === ap3RequestId || s.assignedMeta.some((m) => m.ap3RequestId === ap3RequestId)),
      );
      return found ? clone(found) : undefined;
    },
    async listActiveStepsDue(workspaceId, beforeMs, limit = 100) {
      return [...steps.values()]
        .filter((s) => s.workspaceId === workspaceId && s.status === "active" && s.dueAt !== null && s.dueAt <= beforeMs)
        .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async listWorkspacesWithActiveSteps() {
      const set = new Set<string>();
      for (const step of steps.values()) {
        if (step.status === "active") set.add(step.workspaceId);
      }
      return [...set].sort((a, b) => a.localeCompare(b));
    },
    async putStep(step) {
      steps.set(k(step.workspaceId, step.id), clone(step));
    },
    async deleteStepsForRequest(workspaceId, requestId) {
      for (const [key, step] of steps) {
        if (step.workspaceId === workspaceId && step.requestId === requestId) steps.delete(key);
      }
    },

    async listComments(workspaceId, requestId) {
      return [...comments.values()]
        .filter((c) => c.workspaceId === workspaceId && c.requestId === requestId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async addComment(comment) {
      comments.set(k(comment.workspaceId, comment.id), clone(comment));
    },

    async putChatCard(card) {
      chatCards.set(k(card.workspaceId, card.messageId), clone(card));
    },
    async getChatCard(workspaceId, messageId) {
      const found = chatCards.get(k(workspaceId, messageId));
      return found ? clone(found) : undefined;
    },
    async listChatCardsByMessages(workspaceId, messageIds) {
      const set = new Set(messageIds);
      return [...chatCards.values()]
        .filter((c) => c.workspaceId === workspaceId && set.has(c.messageId))
        .map(clone);
    },
    async listChatCardsForRequest(workspaceId, requestId) {
      return [...chatCards.values()]
        .filter((c) => c.workspaceId === workspaceId && c.requestId === requestId)
        .sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId))
        .map(clone);
    },

    async getAwayDelegate(workspaceId, userId) {
      const found = delegates.get(k(workspaceId, userId));
      return found ? clone(found) : undefined;
    },
    async listAwayDelegates(workspaceId) {
      return [...delegates.values()]
        .filter((d) => d.workspaceId === workspaceId)
        .sort((a, b) => a.userId.localeCompare(b.userId))
        .map(clone);
    },
    async putAwayDelegate(delegate) {
      delegates.set(k(delegate.workspaceId, delegate.userId), clone(delegate));
    },
    async deleteAwayDelegate(workspaceId, userId) {
      return delegates.delete(k(workspaceId, userId));
    },

    async getAgentDelegation(workspaceId, userId, templateId) {
      const found = agentDelegations.get(k(workspaceId, userId, templateId));
      return found ? clone(found) : undefined;
    },
    async listAgentDelegations(workspaceId, userId) {
      return [...agentDelegations.values()]
        .filter((d) => d.workspaceId === workspaceId && (!userId || d.userId === userId))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async putAgentDelegation(delegation) {
      agentDelegations.set(k(delegation.workspaceId, delegation.userId, delegation.templateId), clone(delegation));
    },
    async deleteAgentDelegation(workspaceId, userId, templateId) {
      return agentDelegations.delete(k(workspaceId, userId, templateId));
    },
  };

  return repo;
}
