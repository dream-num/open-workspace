import type {
  FormsRepository,
  StoredForm,
  StoredFormDedupKey,
  StoredFormResponse,
  StoredFormUpload,
  StoredPublicChallenge,
  StoredSheetSyncState,
} from "./repository.ts";

/*
 * In-memory implementation of `FormsRepository` for fast unit tests.
 */

const clone = <T>(val: T): T => structuredClone(val);

export function memoryForms(): FormsRepository {
  const forms = new Map<string, StoredForm>();
  const dedupKeys = new Map<string, StoredFormDedupKey>();
  const responses = new Map<string, StoredFormResponse>();
  const rateLimits = new Map<string, { count: number; updatedAt: number; windowStart: number }>();
  const challenges = new Map<string, StoredPublicChallenge>();
  const uploads = new Map<string, StoredFormUpload>();
  const sheetSync = new Map<string, StoredSheetSyncState>();

  const k = (...parts: (string | number)[]) => parts.join("\0");

  const repo: FormsRepository = {
    async atomically(work) {
      return work(repo);
    },

    async getForm(workspaceId, formId) {
      const f = forms.get(k(workspaceId, formId));
      return f ? clone(f) : undefined;
    },
    async getFormByFileId(workspaceId, fileId) {
      for (const f of forms.values()) {
        if (f.workspaceId === workspaceId && f.fileId === fileId) return clone(f);
      }
      return undefined;
    },
    async getFormByPublicToken(publicToken) {
      for (const f of forms.values()) {
        if (f.publicToken && f.publicToken === publicToken) return clone(f);
      }
      return undefined;
    },
    async listForms(workspaceId) {
      return [...forms.values()]
        .filter((f) => f.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(clone);
    },
    async listWorkspacesWithForms() {
      return [...new Set([...forms.values()].map((f) => f.workspaceId))].sort();
    },
    async listFormsByBaseFile(workspaceId, baseFileId) {
      return [...forms.values()]
        .filter((f) => f.workspaceId === workspaceId && f.baseFileId === baseFileId)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(clone);
    },
    async createForm(form) {
      forms.set(k(form.workspaceId, form.id), clone(form));
    },
    async updateForm(form, expectedVersion) {
      const existing = forms.get(k(form.workspaceId, form.id));
      if (!existing || existing.version !== expectedVersion) return false;
      forms.set(k(form.workspaceId, form.id), clone(form));
      return true;
    },
    async deleteForm(workspaceId, formId) {
      const removed = forms.delete(k(workspaceId, formId));
      if (removed) {
        dedupKeys.delete(k(workspaceId, formId));
        sheetSync.delete(k(workspaceId, formId));
        for (const [rk, r] of responses.entries()) {
          if (r.workspaceId === workspaceId && r.formId === formId) responses.delete(rk);
        }
        for (const [uk, u] of uploads.entries()) {
          if (u.workspaceId === workspaceId && u.formId === formId) uploads.delete(uk);
        }
      }
      return removed;
    },

    async getDedupKey(workspaceId, formId) {
      const rec = dedupKeys.get(k(workspaceId, formId));
      return rec ? clone(rec) : undefined;
    },
    async putDedupKey(record) {
      const key = k(record.workspaceId, record.formId);
      if (!dedupKeys.has(key)) dedupKeys.set(key, clone(record));
    },

    async getResponse(workspaceId, responseId) {
      const r = responses.get(k(workspaceId, responseId));
      return r ? clone(r) : undefined;
    },
    async listResponses(workspaceId, formId, options) {
      const all = [...responses.values()]
        .filter((r) => r.workspaceId === workspaceId && r.formId === formId)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? all.length;
      return all.slice(offset, offset + limit).map(clone);
    },
    async countResponses(workspaceId, formId) {
      let n = 0;
      for (const r of responses.values()) {
        if (r.workspaceId === workspaceId && r.formId === formId) n += 1;
      }
      return n;
    },
    async listResponsesByRespondent(workspaceId, formId, userId) {
      return [...responses.values()]
        .filter((r) => r.workspaceId === workspaceId && r.formId === formId && r.respondentUserId === userId)
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(clone);
    },
    async hasResponseByDedupHash(workspaceId, formId, dedupHash) {
      for (const r of responses.values()) {
        if (r.workspaceId === workspaceId && r.formId === formId && r.dedupHash === dedupHash) return true;
      }
      return false;
    },
    async createResponse(response) {
      if (response.dedupHash !== null) {
        for (const r of responses.values()) {
          if (r.workspaceId === response.workspaceId && r.formId === response.formId && r.dedupHash === response.dedupHash) {
            return false;
          }
        }
      }
      responses.set(k(response.workspaceId, response.id), clone(response));
      return true;
    },
    async updateResponse(response, expectedVersion) {
      const existing = responses.get(k(response.workspaceId, response.id));
      if (!existing || existing.version !== expectedVersion) return false;
      responses.set(k(response.workspaceId, response.id), clone(response));
      return true;
    },
    async deleteResponse(workspaceId, responseId) {
      return responses.delete(k(workspaceId, responseId));
    },
    async markResponsesLocked(workspaceId, formId, responseIds, locked, updatedAt) {
      const targets = new Set(responseIds);
      let count = 0;
      for (const [rk, r] of responses.entries()) {
        if (r.workspaceId === workspaceId && r.formId === formId && targets.has(r.id)) {
          responses.set(rk, { ...r, recordLocked: locked, updatedAt });
          count += 1;
        }
      }
      return count;
    },
    async listLockedBaseRecordIds(workspaceId, baseFileId, tableId) {
      const matchingFormIds = new Set<string>();
      for (const f of forms.values()) {
        if (f.workspaceId === workspaceId && f.baseFileId === baseFileId && (!tableId || f.tableId === tableId)) {
          matchingFormIds.add(f.id);
        }
      }
      if (matchingFormIds.size === 0) return [];
      const ids = new Set<string>();
      for (const r of responses.values()) {
        if (r.workspaceId === workspaceId && matchingFormIds.has(r.formId) && r.recordLocked) {
          ids.add(r.baseRecordId);
        }
      }
      return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async listLockedBaseRecordsByTable(workspaceId, baseFileId) {
      const tableByForm = new Map<string, string>();
      for (const f of forms.values()) {
        if (f.workspaceId === workspaceId && f.baseFileId === baseFileId) {
          tableByForm.set(f.id, f.tableId);
        }
      }
      if (tableByForm.size === 0) return [];
      const seen = new Set<string>();
      const out: { tableId: string; baseRecordId: string }[] = [];
      for (const r of responses.values()) {
        const tableId = tableByForm.get(r.formId);
        if (r.workspaceId === workspaceId && tableId && r.recordLocked) {
          const pairKey = `${tableId}\0${r.baseRecordId}`;
          if (!seen.has(pairKey)) {
            seen.add(pairKey);
            out.push({ tableId, baseRecordId: r.baseRecordId });
          }
        }
      }
      return out.sort((a, b) =>
        (a.tableId < b.tableId ? -1 : a.tableId > b.tableId ? 1 : 0)
        || (a.baseRecordId < b.baseRecordId ? -1 : a.baseRecordId > b.baseRecordId ? 1 : 0),
      );
    },

    async incrementRateLimit(workspaceId, formId, bucketKey, windowStart, now) {
      const key = k(workspaceId, formId, bucketKey, windowStart);
      const prev = rateLimits.get(key);
      const next = (prev?.count ?? 0) + 1;
      rateLimits.set(key, { count: next, updatedAt: now, windowStart });
      return next;
    },
    async getRateLimitCount(workspaceId, formId, bucketKey, windowStart) {
      return rateLimits.get(k(workspaceId, formId, bucketKey, windowStart))?.count ?? 0;
    },
    async pruneRateLimits(beforeWindowStart) {
      let removed = 0;
      for (const [key, entry] of rateLimits.entries()) {
        if (entry.windowStart < beforeWindowStart) {
          rateLimits.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    async createChallenge(challenge) {
      challenges.set(k(challenge.workspaceId, challenge.nonce), clone(challenge));
    },
    async getChallenge(workspaceId, nonce) {
      const entry = challenges.get(k(workspaceId, nonce));
      return entry ? clone(entry) : undefined;
    },
    async consumeChallenge(workspaceId, nonce, formId, clientHash, answer, now) {
      const key = k(workspaceId, nonce);
      const entry = challenges.get(key);
      if (!entry || entry.formId !== formId || entry.clientHash !== clientHash || entry.usedAt !== null || entry.expiresAt < now) {
        return false;
      }
      if (entry.expectedAnswer !== answer.trim()) return false;
      challenges.set(key, { ...entry, usedAt: now });
      return true;
    },
    async pruneExpiredChallenges(now) {
      let removed = 0;
      for (const [key, c] of challenges.entries()) {
        if (c.expiresAt < now || c.usedAt !== null) {
          challenges.delete(key);
          removed += 1;
        }
      }
      return removed;
    },

    async createUpload(upload) {
      uploads.set(k(upload.workspaceId, upload.id), clone(upload));
    },
    async getUpload(workspaceId, uploadId) {
      const u = uploads.get(k(workspaceId, uploadId));
      return u ? clone(u) : undefined;
    },
    async linkUploadsToResponse(workspaceId, formId, uploadIds, responseId) {
      const wanted = new Set(uploadIds);
      for (const [uk, u] of uploads.entries()) {
        if (u.workspaceId === workspaceId && u.formId === formId && wanted.has(u.id)) {
          uploads.set(uk, { ...u, responseId });
        }
      }
    },
    async listUploadsForForm(workspaceId, formId) {
      return [...uploads.values()]
        .filter((u) => u.workspaceId === workspaceId && u.formId === formId)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(clone);
    },

    async getSheetSyncState(workspaceId, formId) {
      const s = sheetSync.get(k(workspaceId, formId));
      return s ? clone(s) : undefined;
    },
    async putSheetSyncState(state) {
      sheetSync.set(k(state.workspaceId, state.formId), clone(state));
    },
  };

  return repo;
}
