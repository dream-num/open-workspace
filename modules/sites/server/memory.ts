import type { SitesRepository, StoredBinding, StoredHome, StoredProject, StoredProposal, StoredRelease, StoredSubmission, StoredVersion } from "./repository.ts";

/* The Sites in memory: the repository's second implementation, for tests. */
export function memorySites(): SitesRepository {
  let state = {
    projects: new Map<string, StoredProject>(), versions: new Map<string, StoredVersion>(), blobs: new Map<string, string>(),
    releases: new Map<string, StoredRelease>(), proposals: new Map<string, StoredProposal>(),
    bindings: new Map<string, StoredBinding>(), submissions: new Map<string, StoredSubmission>(), homes: new Map<string, StoredHome>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (...parts: (string | number)[]) => parts.join("\u0000");
  const store: SitesRepository = {
    async project(workspace, id) { const found = state.projects.get(key(workspace, id)); return found && copy(found); },
    async projects(workspace, ids) {
      return [...state.projects.values()].filter((project) => project.workspace === workspace && (!ids || ids.includes(project.id)))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async projectAt(workspace, address) {
      const found = [...state.projects.values()].find((project) => project.workspace === workspace && project.address === address);
      return found && copy(found);
    },
    async addProject(project) {
      const at = key(project.workspace, project.id);
      if (state.projects.has(at)) return false;
      if (project.address && [...state.projects.values()].some((other) => other.workspace === project.workspace && other.address === project.address)) throw new Error("That address is taken.");
      state.projects.set(at, copy(project));
      return true;
    },
    async putProject(project, expectedVersion) {
      const at = key(project.workspace, project.id);
      if (state.projects.get(at)?.version !== expectedVersion) return false;
      if (project.address && [...state.projects.values()].some((other) => other.workspace === project.workspace && other.id !== project.id && other.address === project.address)) {
        throw new Error("That address is taken.");
      }
      state.projects.set(at, copy(project));
      return true;
    },
    async removeProject(workspace, id) {
      state.projects.delete(key(workspace, id));
      for (const [at, entry] of state.versions) if (entry.workspace === workspace && entry.site === id) state.versions.delete(at);
      for (const [at, entry] of state.releases) if (entry.workspace === workspace && entry.site === id) state.releases.delete(at);
      for (const [at, entry] of state.proposals) if (entry.workspace === workspace && entry.site === id) state.proposals.delete(at);
      for (const [at, entry] of state.bindings) if (entry.workspace === workspace && entry.site === id) state.bindings.delete(at);
    },
    async version(workspace, site, version) { const found = state.versions.get(key(workspace, site, version)); return found && copy(found); },
    async versions(workspace, site, limit) {
      return [...state.versions.values()].filter((entry) => entry.workspace === workspace && entry.site === site)
        .sort((left, right) => right.version - left.version).slice(0, limit).map(copy);
    },
    async addVersion(version) {
      const at = key(version.workspace, version.site, version.version);
      if (state.versions.has(at)) throw new Error("That version exists already.");
      state.versions.set(at, copy(version));
    },
    async blobs(workspace, hashes) {
      return new Map(hashes.filter((hash) => state.blobs.has(key(workspace, hash))).map((hash) => [hash, state.blobs.get(key(workspace, hash))!]));
    },
    async putBlob(workspace, hash, base64) { if (!state.blobs.has(key(workspace, hash))) state.blobs.set(key(workspace, hash), base64); },
    async release(workspace, id) { const found = state.releases.get(key(workspace, id)); return found && copy(found); },
    async releases(workspace, site) {
      return [...state.releases.values()].filter((entry) => entry.workspace === workspace && entry.site === site)
        .sort((left, right) => right.number - left.number).map(copy);
    },
    async addRelease(release) {
      if ([...state.releases.values()].some((entry) => entry.workspace === release.workspace && entry.site === release.site && entry.number === release.number)) {
        throw new Error("That release number exists already.");
      }
      state.releases.set(key(release.workspace, release.id), copy(release));
    },
    async proposal(workspace, id) { const found = state.proposals.get(key(workspace, id)); return found && copy(found); },
    async proposals(workspace, site) {
      return [...state.proposals.values()].filter((entry) => entry.workspace === workspace && entry.site === site)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).map(copy);
    },
    async putProposal(proposal) { state.proposals.set(key(proposal.workspace, proposal.id), copy(proposal)); },
    async bindings(workspace, site) {
      return [...state.bindings.values()].filter((entry) => entry.workspace === workspace && entry.site === site)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async binding(workspace, id) { const found = state.bindings.get(key(workspace, id)); return found && copy(found); },
    async putBinding(binding) {
      if ([...state.bindings.values()].some((other) => other.workspace === binding.workspace && other.site === binding.site && other.id !== binding.id && other.name === binding.name)) {
        throw new Error("That name is taken.");
      }
      state.bindings.set(key(binding.workspace, binding.id), copy(binding));
    },
    async removeBinding(workspace, id) {
      state.bindings.delete(key(workspace, id));
      for (const [at, entry] of state.submissions) if (entry.workspace === workspace && entry.binding === id) state.submissions.delete(at);
    },
    async submission(workspace, binding, id) { const found = state.submissions.get(key(workspace, binding, id)); return found && copy(found); },
    async claimSubmission(submission) {
      const at = key(submission.workspace, submission.binding, submission.id);
      if (state.submissions.has(at)) return false;
      state.submissions.set(at, copy(submission));
      return true;
    },
    async completeSubmission(workspace, binding, id, result) {
      const found = state.submissions.get(key(workspace, binding, id));
      if (found) found.result = copy(result);
    },
    async releaseSubmission(workspace, binding, id) { state.submissions.delete(key(workspace, binding, id)); },
    async home(workspace) { const found = state.homes.get(workspace); return found && copy(found); },
    async putHome(home, expectedVersion) {
      if ((state.homes.get(home.workspace)?.version ?? 0) !== expectedVersion) return false;
      state.homes.set(home.workspace, copy(home));
      return true;
    },
    async removeHome(workspace) { state.homes.delete(workspace); },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
