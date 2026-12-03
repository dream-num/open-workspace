import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { AppGrant } from "./apps-repository.ts";
import { APP_SESSION_HOURS, sessionLifetimes, sessionName, sessionSettings, WEB_SESSION_HOURS } from "./session-control.ts";

const HOUR = 3_600_000;
const now = 1_000 * HOUR;
const grant: AppGrant = { id: "g", workspace: "acme", userId: "ada", clientId: "app", scopes: ["read"], createdAt: 1 };
/** Settings of one organization; `fail` makes every read throw, as a database that is away does. */
const settings = (values: Record<string, number | boolean | string>, fail = false) => ({
  value: async (key: string, at?: { organization?: string }) => {
    if (fail) throw new Error("the settings are away");
    return at?.organization === "acme" ? values[key] : undefined;
  },
}) as unknown as ConfigurationService;
test("the defaults are Google's: 14 days for a web session, 16 hours for an app that administers", () => {
  const byKey = Object.fromEntries(sessionSettings.map((setting) => [setting.key, setting]));
  assert.deepEqual([byKey["identity.sessionMaxHours"].default, WEB_SESSION_HOURS], [336, 336]);
  assert.deepEqual([byKey["identity.appSessionMaxHours"].default, APP_SESSION_HOURS], [16, 16]);
  assert.deepEqual([byKey["identity.appSessionScope"].default, byKey["identity.appSessionScope"].options], ["administration", ["administration", "all"]]);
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

/** What is known of the app beside its token: not trusted by the organization, and no terminal its person trusts. */
const plain = { trusted: async () => false, trustedTerminal: async () => false };
const trustedApp = { ...plain, trusted: async () => true };
const trustedTerminal = { ...plain, trustedTerminal: async () => true };
const administering: AppGrant = { ...grant, scopes: ["read", "write", "administer"] };
const ago = (hours: number, of: AppGrant = grant) => ({ signedInAt: now - hours * HOUR, grant: of });

test("settings that cannot be read let nobody in on an old sign-in", async () => {
  const away = sessionLifetimes(settings({}, true));
  assert.equal(await away.web(now - 3 * HOUR, "acme", now), "unknown");
  assert.equal(await away.app(ago(3), plain, now), "unknown");
  assert.equal(await away.app(ago(3, administering), plain, now), "unknown");
  // What is asked of the app failing is no better: a trust that cannot be read is not taken to hold.
  const failing = { trusted: async () => false, trustedTerminal: async (): Promise<boolean> => { throw new Error("the trusts are away"); } };
  assert.equal(await sessionLifetimes(settings({})).app(ago(3), failing, now), "unknown");
  // Younger than any organization may ask for, nothing needs reading.
  assert.equal(await away.web(now - HOUR / 2, "acme", now), false);
  assert.equal(await away.app(ago(0.5), plain, now), false);
});

test("by default only an app that holds administration signs in again after 16 hours", async () => {
  const lifetimes = sessionLifetimes(settings({}));
  assert.equal(await lifetimes.app(ago(15, administering), plain, now), false);
  assert.equal(await lifetimes.app(ago(17, administering), plain, now), true);
  assert.equal(await lifetimes.appHours(ago(17, administering)), 16);
  // A person's token that names no sign-in is refused, whatever it holds.
  assert.equal(await lifetimes.app({ grant }, plain, now), true);
  assert.equal(await lifetimes.app({ grant: administering }, plain, now), true);
});

test("an app that does not administer follows the web session's length", async () => {
  const defaults = sessionLifetimes(settings({}));
  assert.equal(await defaults.app(ago(17), plain, now), false);
  assert.equal(await defaults.app(ago(335), plain, now), false);
  assert.equal(await defaults.app(ago(337), plain, now), true);
  assert.equal(await defaults.appHours(ago(337)), 336);
  // The organization's own web length holds for it, and its app length does not.
  const shorter = sessionLifetimes(settings({ "identity.sessionMaxHours": 48, "identity.appSessionMaxHours": 2 }));
  assert.equal(await shorter.app(ago(47), plain, now), false);
  assert.equal(await shorter.app(ago(49), plain, now), true);
  assert.equal(await shorter.app(ago(3, administering), plain, now), true);
});

test("an organization may ask every connected app to sign in again as often", async () => {
  const all = sessionLifetimes(settings({ "identity.appSessionScope": "all", "identity.appSessionMaxHours": 8 }));
  assert.equal(await all.app(ago(7), plain, now), false);
  assert.equal(await all.app(ago(9), plain, now), true);
  assert.equal(await all.appHours(ago(9)), 8);
  assert.equal(await all.app(ago(9, administering), plain, now), true);
  // Another organization, which set nothing, keeps the default for the same app.
  assert.equal(await all.app(ago(9, { ...grant, workspace: "other" }), plain, now), false);
});

test("a terminal its person trusts keeps its trust's own limit, unless it holds administration", async () => {
  const all = sessionLifetimes(settings({ "identity.appSessionScope": "all", "identity.appSessionMaxHours": 8 }));
  assert.equal(await all.app(ago(100), trustedTerminal, now), false);
  // Once the trust no longer holds, the organization's length does again.
  assert.equal(await all.app(ago(100), plain, now), true);
  assert.equal(await all.app(ago(9, administering), trustedTerminal, now), true);
  assert.equal(await sessionLifetimes(settings({})).app(ago(17, administering), trustedTerminal, now), true);
});

test("a trusted app is exempt only where the organization says so, and a service account is no person's session", async () => {
  const strict = sessionLifetimes(settings({ "identity.appSessionScope": "all", "identity.appSessionMaxHours": 8 }));
  const exempting = sessionLifetimes(settings({ "identity.appSessionScope": "all", "identity.appSessionMaxHours": 8, "identity.appSessionTrustedExempt": true }));
  assert.equal(await strict.app(ago(100), trustedApp, now), true);
  assert.equal(await exempting.app(ago(100), trustedApp, now), false);
  assert.equal(await exempting.app(ago(100, administering), trustedApp, now), false);
  assert.equal(await exempting.app(ago(100), plain, now), true);
  assert.equal(await strict.app({ grant, service: { state: "active", workspaceName: "Acme" } }, plain, now), false);
  assert.equal(await strict.app({ grant, signIn: true }, plain, now), false);
});

test("a session's name is not the id it is kept under, and is the same each time", () => {
  const stored = "a".repeat(64);
  assert.equal(sessionName(stored), sessionName(stored));
  assert.notEqual(sessionName(stored), sessionName("b".repeat(64)));
  assert.equal(sessionName(stored).includes(stored.slice(0, 8)), false);
  assert.match(sessionName(stored), /^[\w-]{24}$/);
});
