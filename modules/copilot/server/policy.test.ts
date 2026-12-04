import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { createPolicy, policySettings } from "./policy.ts";

/* The agent's rules at four levels (decision 0042; WSA-011, WSA-060 to WSA-064): composition, autonomy, explanation. */

const as = (id: string): ExecutionContext => ({ workspace: "acme", role: "member", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" });
const effects: Record<string, "none" | "write" | "external" | "destructive"> = {
  "office.sheet.read": "none", "office.sheet.write": "write", "chat.message.send": "write", "drive.file.trash": "destructive", "modelsfixture.text.summarize": "external",
};

function setup(deployment: Record<string, string | boolean> = {}, groups: Record<string, string[]> = {}) {
  const repository = memoryConfig();
  const configuration = createConfiguration({
    definitions: policySettings, repository, secrets: sealedSecrets(repository, Buffer.alloc(32)),
    deployment: { values: new Map(Object.entries(deployment).map(([key, value]) => [key, { value, source: "environment" as const }])), unknown: [] },
    groupsOf: async (_organization, user) => groups[user] ?? [],
  });
  const change = (key: string, scope: "organization" | "group" | "user", at: { group?: string; user?: string }, value: unknown, lock?: string) =>
    configuration.change(key, scope, { organization: "acme", ...at }, { value, expectedVersion: 0, actor: "admin", ...(lock ? { lock } : {}) });
  return { policy: createPolicy(configuration, (capability) => effects[capability]), change };
}

test("a person's agent has For me until they choose, within what the levels above leave, and a fixed level overrides their choice (WSA-011, WAT-05)", async () => {
  const { policy, change } = setup();
  assert.deepEqual(await policy.autonomy(as("ada")), { value: "forMe", level: "default" });
  const chose = await policy.change(as("ada"), "copilot.agentAutonomy", "forMeAndOthers", 0);
  assert.deepEqual([chose.value, chose.level, chose.own], ["forMeAndOthers", "person", "forMeAndOthers"]);
  // A ceiling the organization sets, without a lock, narrows the choice; a person who chose nothing keeps For me.
  await change("copilot.agentAutonomy", "organization", {}, "forMe");
  assert.deepEqual((await policy.autonomy(as("ada"))).value, "forMe");
  assert.deepEqual((await policy.autonomy(as("bob"))), { value: "forMe", level: "organization" });
  // Fixed at Suggest: Ada's own choice is overridden, with why, and only Suggest is left to choose.
  const { policy: fixed, change: fix } = setup();
  await fixed.change(as("ada"), "copilot.agentAutonomy", "forMe", 0);
  await fix("copilot.agentAutonomy", "organization", {}, "suggest", "Pilot: propose everything.");
  const rule = (await fixed.rules(as("ada"))).find((entry) => entry.key === "copilot.agentAutonomy")!;
  assert.deepEqual([rule.value, rule.level, rule.own, rule.overridden, rule.locked], ["suggest", "organization", "forMe", true, { level: "organization", reason: "Pilot: propose everything." }]);
  assert.deepEqual(rule.choices.map((choice) => choice.available), [true, false, false]);
  await assert.rejects(fixed.change(as("ada"), "copilot.agentAutonomy", "forMe", 1), /Locked by the organization/);
  // Suggest asks before every change and still reads directly.
  assert.equal((await fixed.explain(as("ada"), "office.sheet.write")).decision, "ask");
  assert.equal((await fixed.explain(as("ada"), "office.sheet.read")).decision, "allowed");
});

test("the strictest rule wins across the levels and across a person's groups, and each says where it comes from (WSA-062, WSA-064, WAT-22)", async () => {
  const { policy, change } = setup({ "copilot.agentOutsideMail": "forbidden" }, { ada: ["sales", "projects"], grace: ["projects"] });
  await change("copilot.agentSpeaksChat", "group", { group: "sales" }, "forbidden");
  await change("copilot.agentSpeaksChat", "group", { group: "projects" }, "allowed");
  await change("copilot.agentDestructiveActions", "organization", {}, "ask", "Deleting is always asked.");
  const posting = await policy.explain(as("ada"), "chat.message.send");
  assert.deepEqual([posting.decision, posting.rule.key, posting.rule.level, posting.rule.groups], ["forbidden", "copilot.agentSpeaksChat", "group", ["sales"]]);
  // Grace is only in Projects: posting is not forbidden for her agent, and For me asks first.
  assert.deepEqual([(await policy.explain(as("grace"), "chat.message.send")).decision], ["ask"]);
  const deleting = await policy.explain(as("ada"), "drive.file.trash");
  assert.deepEqual([deleting.decision, deleting.rule.key, deleting.rule.level, deleting.rule.locked?.reason], ["ask", "copilot.agentDestructiveActions", "organization", "Deleting is always asked."]);
  // A capability not installed here is explained from what the rules know of it.
  const mail = await policy.explain(as("ada"), "mail.message.send");
  assert.deepEqual([mail.installed, mail.effect, mail.decision, mail.rule.key, mail.rule.level], [false, "external", "forbidden", "copilot.agentOutsideMail", "deployment"]);
  assert.match(mail.because, /^The agent may not call it: copilot\.agentOutsideMail is forbidden, set by the deployment\.$/);
  // Nothing the person sets loosens a rule above: outside mail is not offered, with why (WAT-23).
  const outside = (await policy.rules(as("ada"))).find((entry) => entry.key === "copilot.agentOutsideMail")!;
  assert.deepEqual(outside.choices, [{ value: "forbidden", available: true }, { value: "ask", available: false, reason: "The deployment forbids it." }, { value: "allowed", available: false, reason: "The deployment forbids it." }]);
  await assert.rejects(policy.change(as("ada"), "copilot.agentSpeaksChat", "allowed", 0), /forbids it|allows at most/);
  await assert.rejects(policy.change(as("ada"), "copilot.notARule", "allowed", 0), /not a rule/);
});

test("an app's rule holds for its capabilities and Drive's for the editors' files, and gives the authorization service its limit (WSA-061, WAT-24)", async () => {
  const { policy, change } = setup();
  assert.deepEqual(await policy.appLimit(as("ada"), "drive"), { access: "change", rule: "copilot.agentAppDrive", level: "default" });
  assert.deepEqual(await policy.appLimit(as("ada"), "modelsfixture"), { access: "change" });
  await change("copilot.agentAppDrive", "organization", {}, "read");
  assert.deepEqual(await policy.appLimit(as("ada"), "drive"), { access: "read", rule: "copilot.agentAppDrive", level: "organization" });
  const writing = await policy.explain(as("ada"), "office.sheet.write");
  assert.deepEqual([writing.decision, writing.rule.key, writing.rule.level], ["forbidden", "copilot.agentAppDrive", "organization"]);
  assert.equal((await policy.explain(as("ada"), "office.sheet.read")).decision, "allowed");
  assert.equal(await policy.memory(as("ada")), true);
  await change("copilot.agentMemory", "organization", {}, false);
  assert.equal(await policy.memory(as("ada")), false);
});

test("4-level meeting hosting and space managing rules strictly narrow and explain themselves (AGH-030, HAT-16)", async () => {
  const { policy, change } = setup({}, { ada: ["g-legal", "g-eng"], grace: ["g-eng"] });
  // Organization sets remove participant to never and locks it.
  await change("copilot.agentHostRemoveParticipant", "organization", {}, "never", "Hosts remove participants in person.");
  const removeRule = await policy.delegationMost("acme", "ada", "host", "rtc.participant.remove");
  assert.equal(removeRule?.ruling, "never");
  assert.deepEqual(removeRule?.rule, { key: "copilot.agentHostRemoveParticipant", level: "organization" });
  assert.equal(removeRule?.locked?.reason, "Hosts remove participants in person.");
  // Lower level (person) cannot widen it.
  await assert.rejects(policy.change(as("ada"), "copilot.agentHostRemoveParticipant", "ask", 0), /Locked|forbids|allows at most/i);
  // copilot.policy.explain names the rule and level.
  const explained = await policy.explain(as("ada"), "rtc.participant.remove");
  assert.equal(explained.decision, "forbidden");
  assert.equal(explained.rule.key, "copilot.agentHostRemoveParticipant");
  assert.equal(explained.rule.level, "organization");
  // Group disables managed mode for g-legal only; Ada is blocked, Grace is still allowed.
  await change("copilot.agentSpaceManagedMode", "group", { group: "g-legal" }, false);
  const adaSpace = await policy.space("acme", "ada");
  const graceSpace = await policy.space("acme", "grace");
  assert.equal(adaSpace.managedMode, false);
  assert.deepEqual(adaSpace.managedModeRule, { key: "copilot.agentSpaceManagedMode", level: "group" });
  assert.equal(graceSpace.managedMode, true);
  // Hearing with guests off at org level affects everyone.
  await change("copilot.agentHearsWithGuests", "organization", {}, false);
  const hearing = await policy.hearing("acme", "grace");
  assert.equal(hearing.allowed, true);
  assert.equal(hearing.withGuests, false);
  assert.equal(hearing.guestsRule?.key, "copilot.agentHearsWithGuests");
});
