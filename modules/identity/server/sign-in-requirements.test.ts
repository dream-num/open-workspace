import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { isSecurityKey, requirementSettings, signInRequirements } from "./sign-in-requirements.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-04T12:00:00Z");
/** Settings as the strictest of a member's groups resolves them: `byUser` overrides for one person, `fail` throws. */
const settings = (values: Record<string, string | number>, byUser: Record<string, Record<string, string>> = {}, fail = false) => ({
  value: async (key: string, at?: { organization?: string; user?: string }) => {
    if (fail) throw new Error("the settings are away");
    if (at?.organization !== "acme") return undefined;
    return byUser[at.user ?? ""]?.[key] ?? values[key];
  },
}) as unknown as ConfigurationService;
const member = (user = "bob", accountSince = now - 100 * DAY) => ({ organization: "acme", user, accountSince });

test("the defaults ask nothing; both requirements narrow by group", () => {
  const byKey = Object.fromEntries(requirementSettings.map((setting) => [setting.key, setting]));
  assert.equal(byKey["identity.secondStep"].default, "optional");
  assert.equal(byKey["identity.securityKey"].default, "optional");
  assert.equal(byKey["identity.secondStepEnrollmentDays"].default, 0);
  // A narrowing enum lists its values from strictest to most permissive, and a group may only make it stricter.
  for (const key of ["identity.secondStep", "identity.securityKey"]) {
    assert.deepEqual([byKey[key].options, byKey[key].narrows, byKey[key].scopes], [["required", "optional"], true, ["organization", "group"]]);
  }
});

test("a required second step is owed by a password alone, and given by a code or any passkey", async () => {
  const required = signInRequirements(settings({ "identity.secondStep": "required" }));
  assert.equal(await required.owed({ method: "password" }, member(), now), "second-step");
  assert.equal(await required.owed({ method: "link" }, member(), now), "second-step");
  assert.equal(await required.owed({}, member(), now), "second-step", "a session that does not say how it signed in gave nothing");
  for (const method of ["code", "passkey", "key"] as const) assert.equal(await required.owed({ method }, member(), now), undefined);
  // The company's provider answers for how its people sign in.
  assert.equal(await required.owed({ method: "provider" }, member(), now), undefined);
  assert.equal(await signInRequirements(settings({})).owed({ method: "password" }, member(), now), undefined);
  assert.equal(await signInRequirements(undefined).owed({ method: "password" }, member(), now), undefined);
});

test("a group requires it of its members alone", async () => {
  const policy = signInRequirements(settings({}, { erin: { "identity.secondStep": "required", "identity.securityKey": "required" } }));
  assert.equal(await policy.owed({ method: "password" }, member("bob"), now), undefined);
  assert.equal(await policy.owed({ method: "password" }, member("erin"), now), "security-key");
  assert.equal(await policy.owed({ method: "code" }, member("erin"), now), "security-key");
  assert.equal(await policy.owed({ method: "passkey" }, member("erin"), now), "security-key", "a synced passkey is not a key");
  assert.equal(await policy.owed({ method: "key" }, member("erin"), now), undefined);
});

test("a new member's enrollment period and a starting date give time, the date for the second step alone", async () => {
  const period = signInRequirements(settings({ "identity.secondStep": "required", "identity.secondStepEnrollmentDays": 7 }));
  assert.equal(await period.owed({ method: "password" }, member("new", now - 6 * DAY), now), undefined);
  assert.equal(await period.owed({ method: "password" }, member("new", now - 8 * DAY), now), "second-step");
  const later = signInRequirements(settings({ "identity.secondStep": "required", "identity.secondStepFrom": "2026-12-05", "identity.securityKey": "required" }));
  assert.equal(await later.owed({ method: "code" }, member(), now), "security-key", "a security key is asked at once");
  const stepOnly = signInRequirements(settings({ "identity.secondStep": "required", "identity.secondStepFrom": "2026-12-05" }));
  assert.equal(await stepOnly.owed({ method: "password" }, member(), now), undefined);
  assert.equal(await stepOnly.owed({ method: "password" }, member(), Date.parse("2026-12-05T00:00:00Z")), "second-step");
  // A date that is not one counts as at once.
  const garbled = signInRequirements(settings({ "identity.secondStep": "required", "identity.secondStepFrom": "soon" }));
  assert.equal(await garbled.owed({ method: "password" }, member(), now), "second-step");
});

test("requirements that cannot be read are owed, not waived", async () => {
  const away = signInRequirements(settings({}, {}, true));
  assert.equal(await away.owed({ method: "password" }, member(), now), "unknown");
  assert.equal(await away.owed({ method: "key" }, member(), now), "unknown");
  assert.equal(await away.owed({ method: "provider" }, member(), now), undefined);
});

test("a passkey is a security key only where its authenticator said it cannot be backed up", () => {
  assert.equal(isSecurityKey({ backupEligible: false }), true);
  assert.equal(isSecurityKey({ backupEligible: true }), false);
  assert.equal(isSecurityKey({}), false);
});
