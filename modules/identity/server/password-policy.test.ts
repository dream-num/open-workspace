import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { hashPassword } from "./password.ts";
import { DEFAULT_POLICY, lengthAgainst, passwordPolicies, passwordPolicySettings, strictest } from "./password-policy.ts";
import type { AccountsRepository } from "./repository.ts";

const DAY = 86_400_000;
const now = 1_000 * DAY;
/** Settings by organization; `fail` makes every read throw, as a database that is away does. */
const settings = (byOrganization: Record<string, Record<string, number | boolean>>, fail = false) => ({
  value: async (key: string, at?: { organization?: string }) => {
    if (fail) throw new Error("the settings are away");
    return at?.organization ? byOrganization[at.organization]?.[key] : undefined;
  },
}) as unknown as ConfigurationService;
const kept = (current?: string, before: string[] = []) => ({
  password: async () => current ? { hash: current, changedAt: now - DAY } : undefined,
  passwordHistory: async () => before,
}) as unknown as AccountsRepository;

test("the defaults are Google's: 8 to 100 characters, strong passwords, no reuse, no expiry, not enforced at sign-in", () => {
  const byKey = Object.fromEntries(passwordPolicySettings.map((setting) => [setting.key, setting]));
  assert.deepEqual([byKey["identity.passwordMinLength"].default, byKey["identity.passwordMinLength"].minimum, byKey["identity.passwordMinLength"].maximum], [8, 8, 100]);
  assert.equal(byKey["identity.passwordStrong"].default, true);
  // Google publishes no history length: Microsoft's default.
  assert.deepEqual([byKey["identity.passwordHistory"].default, byKey["identity.passwordHistory"].minimum, byKey["identity.passwordHistory"].maximum], [24, 1, 24]);
  assert.deepEqual([byKey["identity.passwordMaxLength"].default, byKey["identity.passwordMaxLength"].maximum], [128, 128]);
  assert.equal(byKey["identity.passwordReuse"].default, false);
  assert.deepEqual([byKey["identity.passwordExpiryDays"].default, byKey["identity.passwordExpiryDays"].maximum], [0, 365]);
  assert.equal(byKey["identity.passwordEnforceNextSignIn"].default, false);
  for (const setting of passwordPolicySettings) assert.deepEqual(setting.scopes, ["organization"]);
});

test("the strictest of several policies holds, and lengths that leave no password between them keep the least", () => {
  const loose = { ...DEFAULT_POLICY, reuse: true, expiryDays: 0, strong: false, history: 1 };
  const tight = { ...DEFAULT_POLICY, minLength: 16, maxLength: 64, expiryDays: 90, enforceAtNextSignIn: true, history: 5 };
  assert.deepEqual(strictest([loose, tight]), { minLength: 16, maxLength: 64, reuse: false, expiryDays: 90, enforceAtNextSignIn: true, strong: true, history: 5 });
  assert.equal(strictest([loose, { ...loose }]).strong, false);
  assert.deepEqual(strictest([{ ...DEFAULT_POLICY, expiryDays: 180 }, { ...DEFAULT_POLICY, expiryDays: 30 }]).expiryDays, 30);
  assert.deepEqual(strictest([{ ...DEFAULT_POLICY, minLength: 40 }, { ...DEFAULT_POLICY, maxLength: 20 }]), { ...DEFAULT_POLICY, minLength: 40, maxLength: 40 });
  assert.deepEqual(strictest([]), DEFAULT_POLICY);
});

test("a kept length stands against the policy, and one not yet known says so", () => {
  const policy = { ...DEFAULT_POLICY, minLength: 16, maxLength: 20 };
  assert.deepEqual([lengthAgainst(policy, 15), lengthAgainst(policy, 16), lengthAgainst(policy, 21), lengthAgainst(policy, undefined)], ["short", "compliant", "long", "unknown"]);
});

test("a password is refused for the policy's lengths, its strength check and, where reuse is refused, as many before as it remembers", async () => {
  const old = await hashPassword("an old garden path in May");
  const current = await hashPassword("the current river of stones");
  const policies = passwordPolicies(settings({}), kept(current, [old]));
  const policy = { ...DEFAULT_POLICY, minLength: 16, maxLength: 30 };
  const ada = { userId: "ada", email: "ada@example.com", name: "Ada Lovelace" };
  assert.equal(await policies.problem("short but ok!", policy, ada), "short");
  assert.equal(await policies.problem("a sentence far longer than thirty characters", policy, ada), "long");
  assert.equal(await policies.problem("adalovelace12345", policy, ada), "personal");
  assert.equal(await policies.problem("an old garden path in May", policy, ada), "reused");
  assert.equal(await policies.problem("the current river of stones", policy, ada), "reused");
  assert.equal(await policies.problem("a brand new lantern at dusk", policy, ada), undefined);
  // Where the organization allows reuse, the old one is taken again; where it remembers only the current one, too.
  assert.equal(await policies.problem("an old garden path in May", { ...policy, reuse: true }, ada), undefined);
  assert.equal(await policies.problem("an old garden path in May", { ...policy, history: 1 }, ada), undefined);
  assert.equal(await policies.problem("the current river of stones", { ...policy, history: 1 }, ada), "reused");
  // Without the strength check, a trivial password of the right length is taken.
  assert.equal(await policies.problem("aaaaaaaaaaaaaaaaaa", policy, ada), "common");
  assert.equal(await policies.problem("aaaaaaaaaaaaaaaaaa", { ...policy, strong: false }, ada), undefined);
});

test("a password owes a change once it expires, or when its length no longer complies and the policy is enforced", () => {
  const policies = passwordPolicies(settings({}), kept());
  const fresh = { hash: "h", changedAt: now - 10 * DAY, length: 14 };
  const old = { ...fresh, changedAt: now - 91 * DAY };
  assert.equal(policies.owed({ ...DEFAULT_POLICY, expiryDays: 90 }, old, now), "expired");
  assert.equal(policies.owed({ ...DEFAULT_POLICY, expiryDays: 90 }, fresh, now), undefined);
  assert.equal(policies.owed({ ...DEFAULT_POLICY, expiryDays: 0 }, old, now), undefined);
  assert.equal(policies.owed({ ...DEFAULT_POLICY, minLength: 16 }, fresh, now), undefined);
  assert.equal(policies.owed({ ...DEFAULT_POLICY, minLength: 16, enforceAtNextSignIn: true }, fresh, now), "policy");
  // A length not known yet is learned at this sign-in; it owes nothing until then.
  assert.equal(policies.owed({ ...DEFAULT_POLICY, minLength: 16, enforceAtNextSignIn: true }, { ...fresh, length: undefined }, now), undefined);
  assert.equal(policies.owed(DEFAULT_POLICY, undefined, now), undefined);
});

test("an organization's policy is read from its settings, and one that cannot be read throws rather than loosening", async () => {
  const policies = passwordPolicies(settings({ acme: { "identity.passwordMinLength": 20, "identity.passwordExpiryDays": 60 }, beta: { "identity.passwordReuse": true } }), kept());
  assert.deepEqual(await policies.of("acme"), { ...DEFAULT_POLICY, minLength: 20, expiryDays: 60 });
  assert.deepEqual(await policies.forOrganizations(["acme", "beta"]), { ...DEFAULT_POLICY, minLength: 20, expiryDays: 60 });
  assert.deepEqual(await policies.forOrganizations([]), DEFAULT_POLICY);
  await assert.rejects(passwordPolicies(settings({}, true), kept()).of("acme"));
  assert.deepEqual(await passwordPolicies(undefined, kept()).of("acme"), DEFAULT_POLICY);
});
