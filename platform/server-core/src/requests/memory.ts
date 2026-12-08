import { decidersNow, type RequestRecord, type RequestRepository } from "./repository.ts";

/* Requests kept in memory: the repository's second implementation, for tests and for a server without a database. */
export function memoryRequests(): RequestRepository {
  let requests = new Map<string, RequestRecord>();
  let reviewInputs = new Map<string, Record<string, unknown>>();
  const copy = (request: RequestRecord): RequestRecord => structuredClone(request);
  const newest = (left: RequestRecord, right: RequestRecord) => right.createdAt - left.createdAt || right.id.localeCompare(left.id);
  const store: RequestRepository = {
    async add(request, reviewInput) {
      const there = [...requests.values()].find((entry) => entry.workspace === request.workspace && entry.key === request.key && entry.state === "waiting");
      if (there) return copy(there);
      requests.set(request.id, copy(request));
      if (reviewInput) reviewInputs.set(request.id, structuredClone(reviewInput));
      return copy(request);
    },
    async reviewInput(id) { return structuredClone(reviewInputs.get(id)); },
    async get(id) { const found = requests.get(id); return found && copy(found); },
    async latest(workspace, key) {
      const found = [...requests.values()].filter((entry) => entry.workspace === workspace && entry.key === key).sort(newest)[0];
      return found && copy(found);
    },
    async list({ workspace, ids, asker, deciders, decidedBy, states, before, limit }) {
      return [...requests.values()].filter((entry) => entry.workspace === workspace && (!asker || entry.asker.id === asker)
        && (!ids || ids.includes(entry.id))
        && (!decidedBy || ((entry.state === "approved" || entry.state === "declined") && entry.decidedBy?.id === decidedBy))
        && (!deciders || (entry.state === "waiting" && decidersNow(entry).some((key) => deciders.includes(key))))
        && (!before || entry.createdAt < before.createdAt || (entry.createdAt === before.createdAt && entry.id.localeCompare(before.id) < 0))
        && (!states || states.includes(entry.state))).sort(decidedBy ? (a, b) => b.decidedAt! - a.decidedAt! || b.id.localeCompare(a.id) : newest).slice(0, limit).map(copy);
    },
    async end(id, end) {
      const found = requests.get(id);
      if (!found || found.state !== "waiting") return undefined;
      Object.assign(found, { state: end.state, decidedAt: end.at, ...(end.by ? { decidedBy: { ...end.by } } : {}), ...(end.reason ? { reason: end.reason } : {}) });
      return copy(found);
    },
    async recordApproval(id, vote) {
      const found = requests.get(id);
      if (!found || found.state !== "waiting") return undefined;
      const existing = found.approvals ?? [];
      if (existing.some((entry) => entry.id === vote.id)) return undefined;
      found.approvals = [...existing, { ...vote }];
      return copy(found);
    },
    async advance(id, from, expiresAt) {
      const found = requests.get(id);
      if (!found || found.state !== "waiting" || found.stage !== from || from + 1 >= found.route.length) return false;
      Object.assign(found, { stage: from + 1, expiresAt });
      return true;
    },
    async use(id, at) {
      const found = requests.get(id);
      if (!found || found.state !== "approved" || found.usedAt !== undefined) return false;
      found.usedAt = at;
      return true;
    },
    async expired(now, limit) {
      return [...requests.values()].filter((entry) => entry.state === "waiting" && entry.expiresAt <= now)
        .sort((left, right) => left.expiresAt - right.expiresAt || left.id.localeCompare(right.id)).slice(0, limit).map(copy);
    },
    async decidedSince(since, limit) {
      return [...requests.values()].filter((entry) => entry.task !== undefined && entry.decidedAt !== undefined && entry.decidedAt >= since)
        .sort(newest).slice(0, limit).map(copy);
    },
    async purge(endedBefore) {
      for (const [id, entry] of requests) if (entry.decidedAt !== undefined && entry.decidedAt < endedBefore) {
        requests.delete(id);
        reviewInputs.delete(id);
      }
    },
    async atomically(change) {
      const before = structuredClone(requests);
      const previousInputs = new Map(reviewInputs);
      try { return await change(store); } catch (error) { requests = before; reviewInputs = previousInputs; throw error; }
    },
  };
  return store;
}
