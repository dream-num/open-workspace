import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Mentionable, MentionableConnector, MentionPlace } from "@open-workspace/server-core/mentionable";
import type { AutomationRepository, Connector } from "./repository.ts";

export function connectorAudience(memberships?: Pick<Memberships, "groupsOf">) {
  async function inGroups(workspace: string, person: string, groups: readonly string[]) {
    if (!groups.length || !memberships) return false;
    const mine = new Set(await memberships.groupsOf(workspace, person));
    return groups.some((group) => mine.has(group));
  }
  /** Whether a connector is offered to a person: their own server, or an audience they are in (AGF-024, AGF-025). */
  async function offeredTo(connector: Connector, person: string) {
    if (connector.kind === "agent" && connector.review !== "allowed") return false;
    if (connector.addedBy) return connector.addedBy.id === person;
    const { audience } = connector;
    return audience.everyone || audience.people.includes(person) || await inGroups(connector.workspace, person, audience.groups);
  }
  return { inGroups, offeredTo };
}

export function mentionableConnectors(repository: AutomationRepository, memberships: Pick<Memberships, "groupsOf"> | undefined,
  isOn: (workspace: string) => Promise<boolean>, agentReady?: (workspace: string, person: string) => Promise<boolean>): Mentionable {
  const { offeredTo } = connectorAudience(memberships);
  async function view(connector: Connector, person: string, place: MentionPlace): Promise<MentionableConnector | undefined> {
    if (!connector.enabled || !connector.audience.places.includes(place) || !await offeredTo(connector, person)) return;
    if (connector.kind === "mcp" && !connector.operations.some(operation => operation.state === "allowed")) return;
    const description = connector.card?.description ?? connector.description ?? "";
    return { id: connector.id, name: connector.name, kind: connector.kind, description: description.replace(/\s+/g, " ").trim() };
  }

  return {
    async list(workspace, person, place) {
      if (!await isOn(workspace)) return [];
      const offered: MentionableConnector[] = [];
      for (const connector of await repository.connectors(workspace)) {
        const item = await view(connector, person, place);
        if (item) offered.push(item);
      }
      return offered;
    },
    async get(workspace, person, place, id) {
      if (!await isOn(workspace)) return;
      const connector = await repository.connector(workspace, id);
      const admitted = connector && await view(connector, person, place);
      if (admitted?.kind === "mcp" && !await agentReady?.(workspace, person)) return;
      return admitted;
    },
  };
}
