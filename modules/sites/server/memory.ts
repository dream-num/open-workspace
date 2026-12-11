import type { SitesRepository, StoredHome, StoredProject, StoredProposal, StoredRelease, StoredVersion } from "./repository.ts";

/* The Sites in memory: the repository's second implementation, for tests. */
export function memorySites(): SitesRepository {
  let state = {
    retained: new Map<string, string>(), projects: new Map<string, StoredProject>(), versions: new Map<string, StoredVersion>(), blobs: new Map<string, string>(),
    releases: new Map<string, StoredRelease>(), proposals: new Map<string, StoredProposal>(), homes: new Map<string, StoredHome>(),
    pageViews: new Map<string, { workspace: string; site: string; day: string; path: string; views: number }>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (...parts: (string | number)[]) => parts.join("\u0000");
  const store: SitesRepository = {
    async listForIndex(workspace, after, limit) {
      return [...state.projects.values()].filter(row => row.workspace === workspace && row.id > after && row.release).map(row => row.id).sort().slice(0, limit);
    },
    async retainFile(workspace, holder, pin) {
      state.retained.set(key(workspace, holder, pin.source, pin.hash), pin.key);
      return true;
    },
    async retainedFile(workspace, holder, source, hash) { return state.retained.get(key(workspace, holder, source, hash)); },
    async project(workspace, id) { const found = state.projects.get(key(workspace, id)); return found && copy(found); },
    async projects(workspace, ids) {
      return [...state.projects.values()].filter((project) => project.workspace === workspace && (!ids || ids.includes(project.id)))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async projectAt(workspace, address) {
      const found = [...state.projects.values()].find((project) => project.workspace === workspace && project.address === address);
      return found && copy(found);
    },
    async projectByDomain(domain) {
      const normalized = domain.trim().toLowerCase();
      const found = [...state.projects.values()].find((project) => project.customDomain?.toLowerCase() === normalized);
      return found && copy(found);
    },
    async publicProjectsByAddress(address) {
      return [...state.projects.values()]
        .filter((project) => Boolean(project.publicAccess) && Boolean(project.release) && (project.address === address || project.id === address))
        .map(copy);
    },
    async recordPageView(workspace, site, day, path) {
      const at = key(workspace, site, day, path);
      const current = state.pageViews.get(at);
      state.pageViews.set(at, { workspace, site, day, path, views: (current?.views ?? 0) + 1 });
    },
    async pageViews(workspace, site, sinceDay) {
      return [...state.pageViews.values()]
        .filter((entry) => entry.workspace === workspace && entry.site === site && entry.day >= sinceDay)
        .sort((left, right) => left.day.localeCompare(right.day) || left.path.localeCompare(right.path))
        .map(({ day, path, views }) => ({ day, path, views }));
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
      for (const [at, entry] of state.pageViews) if (entry.workspace === workspace && entry.site === id) state.pageViews.delete(at);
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
    async home(workspace) { const found = state.homes.get(workspace); return found && copy(found); },
    async putHome(home, expectedVersion) {
      if ((state.homes.get(home.workspace)?.version ?? 0) !== expectedVersion) return false;
      state.homes.set(home.workspace, copy(home));
      return true;
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
