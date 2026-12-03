import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { AppGrant } from "./apps-repository.ts";
import { APP_SESSION_HOURS, sessionLifetimes, sessionName, sessionSettings, WEB_SESSION_HOURS } from "./session-control.ts";

const HOUR = 3_600_000;
const now = 1_000 * HOUR;
const grant: AppGrant = { id: "g", workspace: "acme", userId: "ada", clientId: "app", scopes: ["read"], createdAt: 1 };
/** Settings of one organization; `fail` makes every read throw, as a database that is away does. */
const settings = (values: Record<string, number | boolean>, fail = false) => ({
  value: async (key: string, at?: { organization?: string }) => {
    if (fail) throw new Error("the settings are away");
    return at?.organization === "acme" ? values[key] : undefined;
  },
}) as unknown as ConfigurationService;
const trusted = async () => true;
const untrusted = async () => false;

test("the defaults are Google's: 14 days for a web session, 16 hours for a connected app", () => {
  const byKey = Object.fromEntries(sessionSettings.map((setting) => [setting.key, setting]));
  assert.deepEqual([byKey["identity.sessionMaxHours"].default, WEB_SESSION_HOURS], [336, 336]);
  assert.deepEqual([byKey["identity.appSessionMaxHours"].default, APP_SESSION_HOURS], [16, 16]);
  assert.equal(byKey["identity.appSessionTrustedExempt"].default, false);
  for (const setting of sessionSettings) assert.deepEqual(setting.scopes, ["organization"]);
});

test("a web session is held to the longest of the organization it works in", async () => {
  const lifetimes = sessionLifetimes(settings({ "identity.sessionMaxHours": 2 }));
  assert.equal(await lifetimes.web(now - 3 * HOUR, "acme", now), true);
  assert.equal(await lifetimes.web(now - 1.5 * HOUR, "acme", now), false);
  // Another organization keeps the default, and so does a server without settings.
  assert.equal(await lifetimes.web(now - 3 * HOUR, "other", now), false);
  assert.equal(await lifetimes.web(now - 337 * HOUR, "other", now), true);
  assert.equal(await sessionLifetimes(undefined).web(now - 337 * HOUR, undefined, now), true);
  assert.equal(await lifetimes.webLongest("acme"), 2 * HOUR);
});

test("settings that cannot be read let nobody in on an old sign-in", async () => {
  const away = sessionLifetimes(settings({}, true));
  assert.equal(await away.web(now - 3 * HOUR, "acme", now), "unknown");
  assert.equal(await away.app({ signedInAt: now - 3 * HOUR, grant }, untrusted, now), "unknown");
  // Younger than any organization may ask for, nothing needs reading.
  assert.equal(await away.web(now - HOUR / 2, "acme", now), false);
  assert.equal(await away.app({ signedInAt: now - HOUR / 2, grant }, untrusted, now), false);
});

test("an app's sign-in counts from its person's approval, and a token that names none is refused", async () => {
  const lifetimes = sessionLifetimes(settings({ "identity.appSessionMaxHours": 8 }));
  assert.equal(await lifetimes.app({ signedInAt: now - 9 * HOUR, grant }, untrusted, now), true);
  assert.equal(await lifetimes.app({ signedInAt: now - 7 * HOUR, grant }, untrusted, now), false);
  assert.equal(await lifetimes.app({ grant }, untrusted, now), true);
  // The default where the organization set nothing.
  const other = { ...grant, workspace: "other" };
  assert.equal(await lifetimes.app({ signedInAt: now - 15 * HOUR, grant: other }, untrusted, now), false);
  assert.equal(await lifetimes.app({ signedInAt: now - 17 * HOUR, grant: other }, untrusted, now), true);
  assert.equal(await lifetimes.appHours("acme"), 8);
});

test("a trusted app is exempt only where the organization says so, and a service account is no person's session", async () => {
  const strict = sessionLifetimes(settings({ "identity.appSessionMaxHours": 8 }));
  const exempting = sessionLifetimes(settings({ "identity.appSessionMaxHours": 8, "identity.appSessionTrustedExempt": true }));
  const old = { signedInAt: now - 100 * HOUR, grant };
  assert.equal(await strict.app(old, trusted, now), true);
  assert.equal(await exempting.app(old, trusted, now), false);
  assert.equal(await exempting.app(old, untrusted, now), true);
  assert.equal(await strict.app({ grant, service: { state: "active", workspaceName: "Acme" } }, untrusted, now), false);
  assert.equal(await strict.app({ grant, signIn: true }, untrusted, now), false);
});

test("a session's name is not the id it is kept under, and is the same each time", () => {
  const stored = "a".repeat(64);
  assert.equal(sessionName(stored), sessionName(stored));
  assert.notEqual(sessionName(stored), sessionName("b".repeat(64)));
  assert.equal(sessionName(stored).includes(stored.slice(0, 8)), false);
  assert.match(sessionName(stored), /^[\w-]{24}$/);
});
