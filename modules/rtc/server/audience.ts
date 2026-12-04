import { createHash } from "node:crypto";
import type { AudiencePrincipal } from "@open-workspace/core/audience";
import type { AudienceSource } from "@open-workspace/server-core/audiences";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { RtcRepository } from "./repository.ts";

/*
 * Who is present in a call, for the audience service (AX2; requirements-agent-host, AGH-010, AGH-011;
 * docs/design/agent-host.md, section 9): everyone admitted who has not left, people only, each with their role in
 * the organization now. Whoever is admitted hears what is said, so each of them counts, guests among them; someone
 * still waiting to be let in hears nothing and does not.
 *
 * - An agent in the call is not of its audience: it reads for the people there, never for itself. A participant whose
 *   account is an agent's is left out.
 * - A person the organization no longer has as a member stays listed while they are in the call, with the role of a
 *   guest: the audience service then finds that they are no member and lets nothing be read to the room.
 * - A call that ended, or that is not this organization's, has no audience.
 */
export function callAudience(repository: Pick<RtcRepository, "call" | "participants">, memberships: Pick<Memberships, "roles"> | undefined, agents: Pick<AgentAccounts, "people"> | undefined): AudienceSource {
  return {
    place: "rtc.call",
    async present(workspace, place) {
      const call = await repository.call(workspace, place);
      if (!call || call.state === "ended" || call.state === "failed") return undefined;
      const admitted = (await repository.participants(workspace, place)).filter((participant) => participant.admission === "admitted" && participant.leftAt === undefined);
      const users = [...new Set(admitted.map((participant) => participant.user))];
      // Which of them are agents' accounts, in one read.
      const agentIds = new Set(agents && users.length ? (await agents.people(workspace, users)).map((agent) => agent.id) : []);
      const people = users.filter((user) => !agentIds.has(user));
      const roles = memberships?.roles ? await memberships.roles(workspace, people) : undefined;
      const principals = people.map((id): AudiencePrincipal => ({ id, role: roles ? roles.get(id) ?? "guest" : "member" }));
      const revision = createHash("sha256").update(JSON.stringify(people.slice().sort())).digest("base64url");
      return { workspace, place: { type: "rtc.call", id: place }, revision, principals };
    },
  };
}
