import assert from "node:assert/strict";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { copilotScenario } from "./copilot-testing.ts";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("competing personal agent renames commit one name in the account and the profile", async (t, db) => {
  let reached!: () => void, resume!: () => void;
  const reading = new Promise<void>(resolve => { reached = resolve; });
  const hold = new Promise<void>(resolve => { resume = resolve; });
  let events!: Events;
  const api = await accountsServer(t, { ...db, WORKSPACE_MODULES: "files,drive,organization,authorization,admin,localization,models,copilot" },
    installed.map(module => module.manifest.id !== "copilot" ? module : { ...module, start(context, services) {
      const accounts = services.find(AGENT_ACCOUNTS)!;
      const isMemberName = accounts.isMemberName.bind(accounts);
      t.mock.method(accounts, "isMemberName", async (workspace: string, name: string) => {
        if (name === "First edit") { reached(); await hold; }
        return isMemberName(workspace, name);
      });
      events = services.find(EVENTS)!;
      return module.start(context, services);
    } }));
  const owner = await api.person("pat", "owner");
  const call = (id: string, input = {}) => api.capability(id, input, owner);
  const { body: initial } = await call("copilot.agent.get");
  const rename = (name: string, expectedVersion: number) => call("copilot.agent.update", { name, expectedVersion });
  async function checkSavedName() {
    const { body: profile } = await call("copilot.agent.get");
    const { body: list } = await call("identity.agent.list");
    assert.deepEqual([profile.name, profile.version], ["Saved edit", initial.version + 1]);
    assert.equal(list.agents.find((agent: { id: string }) => agent.id === profile.id)?.name, "Saved edit");
  }
  const first = rename("First edit", initial.version);
  try {
    await Promise.race([reading, first.then(result => assert.fail(JSON.stringify(result.body)))]);
    assert.equal((await rename("Saved edit", initial.version)).status, 200);
  } finally { resume(); }
  assert.equal((await first).status, 409);
  await checkSavedName();

  // An outbox failure after both writes must also roll back both names.
  const publish = events.publish.bind(events);
  t.mock.method(events, "publish", async (...args: Parameters<Events["publish"]>) => {
    if (args[1] === "copilot.agent.changed") throw new Error("Test outbox failure");
    return publish(...args);
  });
  assert.equal((await rename("Failed edit", initial.version + 1)).status, 500);
  await checkSavedName();
});
