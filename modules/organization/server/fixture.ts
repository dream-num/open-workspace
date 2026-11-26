import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { DIRECTORY, type DirectoryAgent } from "@open-workspace/server-core/directory";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. It does what Chat,
 * Drive and to-dos will do for the directory, so that who a guest may find can be proved before they do (PE1, PAT-02,
 * PAT-08): it says which people share a place, and it lists members' agents as Copilot will (decision 0032).
 */

const MODULE = "directoryfixture";
const definition = (id: string, acts: NonNullable<CapabilityDefinition["acts"]>, description: string, input: CapabilityDefinition["input"], output: CapabilityDefinition["output"]): CapabilityDefinition => ({
  id, acts, version: 1, module: MODULE, kind: "command", effect: "write", idempotent: true, execution: "inline",
  channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: ["write"] }, description, input, output,
});

export const directoryFixture: ServerModule = {
  manifest: { id: MODULE, version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [DIRECTORY] },
  start(_context, services) {
    const directory = services.get(DIRECTORY);
    // Places by organization: each a set of people who share it, as a conversation's members do.
    const places = new Map<string, string[][]>();
    const agents = new Map<string, DirectoryAgent[]>();
    directory.registerPlaces({
      module: MODULE,
      async peopleSharedWith(workspace, userId) {
        return (places.get(workspace) ?? []).filter((people) => people.includes(userId)).flat().filter((id) => id !== userId);
      },
    });
    directory.registerAgents({
      module: MODULE,
      async agents(workspace, of) { return (agents.get(workspace) ?? []).filter((agent) => !of || of.includes(agent.of)); },
    });
    return {
      capabilities: [{
        definition: definition(`${MODULE}.place.share`, { act: "share", resource: "organization.directory", reaches: ["people"] }, "Makes a place the given people share, as a conversation or a shared document would, so that a guest among them finds the others. A fixture of the tests.",
          { type: "object", required: ["people"], additionalProperties: false, properties: { people: { type: "array", items: { type: "string" }, description: "User ids." } } },
          { type: "object", required: ["places"], properties: { places: { type: "integer" } } }),
        run(input, context) {
          const { people } = input as { people: string[] };
          const list = places.get(context.workspace) ?? [];
          list.push([...people]);
          places.set(context.workspace, list);
          return { places: list.length };
        },
      }, {
        definition: definition(`${MODULE}.agent.add`, { act: "create", resource: "organization.directory", reaches: ["people"] }, "Lists a member's Workspace Agent in the directory, as Copilot will once agents exist. A fixture of the tests.",
          { type: "object", required: ["id", "name", "of"], additionalProperties: false, properties: { id: { type: "string" }, name: { type: "string" }, of: { type: "string", description: "The member's user id." } } },
          { type: "object", required: ["agents"], properties: { agents: { type: "integer" } } }),
        run(input, context) {
          const { id, name, of } = input as unknown as DirectoryAgent;
          const list = (agents.get(context.workspace) ?? []).filter((agent) => agent.id !== id);
          list.push({ id, name, of });
          agents.set(context.workspace, list);
          return { agents: list.length };
        },
      }],
    };
  },
};
