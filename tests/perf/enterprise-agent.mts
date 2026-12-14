import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { postgresAccounts } from "../../platform/database/src/postgres/accounts.ts";
import { openPostgres } from "../../platform/database/src/postgres/database.ts";
import { workspaceMigrations } from "../../platform/database/src/schema/index.ts";

export interface TestAgent {
  endpoint: string;
  model: string;
  token: string;
}

export function checkAgent(agent: TestAgent) {
  // Only a test relay on the primary's loopback may receive the synthetic workload.
  // The upstream provider credential stays with the operator of that relay.
  assert(/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(agent.endpoint) && agent.token && agent.model, "Expected a dedicated test relay.");
}

// The seeded owner is not one of the measured employees. Only that owner configures
// the synthetic organization's model. All measured calls use ordinary member sessions.
export async function configureAgent(url: string, agent: TestAgent, invoke: (cookie: string, op: string, input: object) => Promise<{ status: number; body: unknown }>) {
  checkAgent(agent);
  assert(/^\/workspace_test_[0-9a-f]+$/.test(new URL(url).pathname));
  const { turnOnWithDefaults } = await import("../../apps/api/src/testing.ts");
  const token = randomBytes(32).toString("hex");
  const session = createHash("sha256").update(token).digest("hex");
  const database = await openPostgres(url, workspaceMigrations);
  try {
    const accounts = postgresAccounts(database);
    const address = "u1@example.test";
    const owners = await accounts.verifiedAccounts([address]);
    assert.deepEqual(owners.get(address), ["u1"], "Expected the synthetic workday owner.");
    await accounts.addAdministrator(address, Date.now());
    await accounts.claimAdministrator(address, "u1");
    await accounts.putSession(session, "u1", Date.now(), Date.now() + 120_000);
    try {
      const run = async (operation: string, input: object) => {
        const reply = await invoke("ow_session=" + token, operation, input);
        assert.equal(reply.status, 200, operation + " HTTP " + reply.status);
        return reply;
      };
      const made = await run("models.connection.create", {
        preset: "openai-compatible", name: "Workday relay", address: agent.endpoint, key: agent.token,
      });
      const { id } = made.body as { id: string };
      assert(id);
      const checked = await run("models.connection.test", { id });
      assert.equal((checked.body as { ok: boolean }).ok, true);
      await run("models.default.set", { kind: "chat", model: { connection: id, model: agent.model } });
      assert.deepEqual(await turnOnWithDefaults(run, ["copilot.assistant"]), ["copilot.assistant"]);
    } finally {
      await accounts.removeSession(session);
    }
  } finally {
    await database.close();
  }
}
