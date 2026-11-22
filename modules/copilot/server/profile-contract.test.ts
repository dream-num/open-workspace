import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import {
  agentProfileSchema, agentProfileSchemaVersion, agentProfileSetting, agentProfileUpdateSchema,
  type AgentProfile, type AgentProfileUpdate,
} from "@open-workspace/copilot-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { agentProfilePlace } from "./profile.ts";

const organization = agentProfilePlace("acme");
const ada = agentProfilePlace("acme", "ada");
const grace = agentProfilePlace("acme", "grace");
const companyMarkdown = "# Assistant\nUse the company writing guide.\n";
const personalMarkdown = "# Preferences\nPrefer short meeting notes.\n";

test("profile records are versioned and an edit supplies neither identity nor policy (COP-06)", () => {
  const ajv = new Ajv();
  const record = ajv.compile<AgentProfile>(agentProfileSchema);
  const edit = ajv.compile<AgentProfileUpdate>(agentProfileUpdateSchema);
  const profile: AgentProfile = {
    schemaVersion: agentProfileSchemaVersion, workspace: "acme", scope: "user", owner: "ada", version: 3, markdown: personalMarkdown,
  };
  assert.ok(record(profile));
  assert.ok(record({ ...profile, scope: "organization", owner: "acme", markdown: companyMarkdown }));
  assert.equal(record({ ...profile, schemaVersion: 2 }), false);
  assert.equal(record({ ...profile, owner: "" }), false);
  const update: AgentProfileUpdate = { scope: "user", expectedVersion: 3, markdown: personalMarkdown };
  assert.ok(edit(update));
  assert.equal(edit({ ...update, scope: "installation" }), false);
  assert.equal(edit({ ...update, expectedVersion: -1 }), false);
  for (const injected of [{ owner: "grace" }, { workspace: "another" }, { lock: "Personal rule" }, { grants: ["drive.*"] }]) {
    assert.equal(edit({ ...update, ...injected }), false);
  }
});

test("configuration resolves personal Markdown with its source and preserves an organization lock (SAT-03)", async () => {
  const repository = memoryConfig();
  const configuration = createConfiguration({
    definitions: [agentProfileSetting], deployment: { values: new Map(), unknown: [] },
    repository, secrets: sealedSecrets(repository, Buffer.alloc(32)),
  });
  const key = agentProfileSetting.key;
  await configuration.change(key, "organization", organization, { value: companyMarkdown, actor: "admin", expectedVersion: 0 });
  assert.deepEqual(await configuration.resolve(key, ada), { key, value: companyMarkdown, source: "organization" });

  const changed = await configuration.change(key, "user", ada, { value: personalMarkdown, actor: "ada", expectedVersion: 0 });
  assert.equal(changed.version, 1);
  assert.deepEqual(await configuration.resolve(key, ada), { key, value: personalMarkdown, source: "user" });
  assert.deepEqual(await configuration.resolve(key, grace), { key, value: companyMarkdown, source: "organization" });
  await assert.rejects(
    configuration.change(key, "user", ada, { value: "An edit based on an old version.", actor: "ada", expectedVersion: 0 }),
    (error) => error instanceof WorkspaceError && error.code === "conflict",
  );

  const otherWorkspace = agentProfilePlace("other");
  const otherAda = agentProfilePlace("other", "ada");
  const otherMarkdown = "# Other workspace\nUse the team's terminology.\n";
  await configuration.change(key, "organization", otherWorkspace, { value: otherMarkdown, actor: "other-admin", expectedVersion: 0 });
  assert.deepEqual(await configuration.resolve(key, otherAda), { key, value: otherMarkdown, source: "organization" });
  assert.equal((await configuration.stored(key, "user", otherAda)).version, 0);
  const otherPersonal = "# Preferences\nWrite detailed status updates.\n";
  await configuration.change(key, "user", otherAda, { value: otherPersonal, actor: "ada", expectedVersion: 0 });
  assert.deepEqual(await configuration.resolve(key, ada), { key, value: personalMarkdown, source: "user" });

  const reason = "Use the published company profile.";
  await configuration.change(key, "organization", organization, { value: companyMarkdown, lock: reason, actor: "admin", expectedVersion: 1 });
  await assert.rejects(
    configuration.change(key, "user", ada, { value: personalMarkdown, actor: "ada", expectedVersion: 1 }),
    (error) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  assert.deepEqual(await configuration.resolve(key, ada), {
    key, value: companyMarkdown, source: "organization", locked: { by: "organization", reason },
  });
  assert.deepEqual(await configuration.resolve(key, otherAda), { key, value: otherPersonal, source: "user" });
});
