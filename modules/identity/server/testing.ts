import assert from "node:assert/strict";
import { test } from "node:test";
import type { User } from "@open-workspace/core/api";
import type { AppsRepository } from "./apps-repository.ts";
import type { AccountsRepository } from "./repository.ts";

/*
 * What every store of accounts and sessions must do, as tests. Each database's implementation runs them
 * (platform/database).
 */

const ada: User = { id: "u-ada", name: "Ada", email: "ada@example.com" };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

export function accountsRepositoryContract(name: string, make: () => AccountsRepository | Promise<AccountsRepository>) {
  test(`${name}: an identity names its user once linked, and a user's details can change`, async () => {
    const store = await make();
    assert.equal(await store.countSignedIn(), 0);
    assert.equal(await store.userOf("https://issuer", "ada"), undefined);
    await store.putUser(ada, 1);
    // A user nobody has signed in as, such as the local person, is not counted.
    assert.equal(await store.countSignedIn(), 0);
    await store.link("https://issuer", "ada", ada.id);
    assert.deepEqual(plain(await store.userOf("https://issuer", "ada")), ada);
    // The same subject with another issuer is someone else.
    assert.equal(await store.userOf("https://other", "ada"), undefined);
    await store.putUser({ id: ada.id, name: "Ada L." }, 2);
    assert.deepEqual(plain(await store.userOf("https://issuer", "ada")), { id: ada.id, name: "Ada L." });
    assert.equal(await store.countSignedIn(), 1);
  });

  test(`${name}: a session names its user until it ends or is removed`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.putSession("s1", ada.id, 10, 100);
    await store.putSession("s2", ada.id, 10, 100);
    assert.equal((await store.session("s1", 99))?.user.id, ada.id);
    assert.equal(await store.session("s1", 100), undefined, "a session has ended at its expiry");
    assert.equal(await store.session("unknown", 50), undefined);
    await store.removeSession("s1");
    assert.equal(await store.session("s1", 50), undefined);
    assert.equal((await store.session("s2", 50))?.user.id, ada.id);
  });

  test(`${name}: a session remembers its person's verified address and the organization it chose`, async () => {
    const store = await make();
    await store.putUser(ada, 1, true);
    await store.putSession("s1", ada.id, 10, 100);
    assert.deepEqual(plain(await store.session("s1", 50)), { user: ada, emailVerified: true });
    await store.setSessionWorkspace("s1", "w-2");
    assert.equal((await store.session("s1", 50))?.workspace, "w-2");
    await store.putUser(ada, 2);
    assert.equal((await store.session("s1", 50))?.emailVerified, false, "a sign-in without a verified address unverifies it");
  });

  test(`${name}: a sign-in attempt is handed out once, and old ones are swept`, async () => {
    const store = await make();
    const attempt = { state: "st", method: "oidc", memo: "{\"verifier\":\"v\"}", returnTo: "#/doc", createdAt: 5 };
    await store.putAttempt(attempt);
    await store.putAttempt({ ...attempt, state: "old", createdAt: 1 });
    const [first, second] = await Promise.all([store.takeAttempt("st"), store.takeAttempt("st")]);
    assert.deepEqual([first, second].filter(Boolean), [attempt]);
    await store.putUser(ada, 1);
    await store.putSession("ended", ada.id, 1, 10);
    await store.putSession("live", ada.id, 1, 100);
    await store.sweep(10, 3);
    assert.equal(await store.takeAttempt("old"), undefined);
    assert.equal(await store.session("ended", 0), undefined, "a swept session is gone, whatever the time asked");
    assert.equal((await store.session("live", 50))?.user.id, ada.id);
  });

  test(`${name}: an administrator's address becomes the person's who signs in with it, once`, async () => {
    const store = await make();
    assert.deepEqual(await store.administrators(), []);
    await store.addAdministrator("Ada@Example.com", 5);
    await store.addAdministrator("ada@example.com", 6);
    assert.deepEqual(plain(await store.administrators()), [{ email: "ada@example.com", addedAt: 5 }]);
    await store.putUser(ada, 1);
    await store.putUser({ id: "u-eve", name: "Eve" }, 1);
    assert.equal(await store.isAdministrator(ada.id), false);
    await store.claimAdministrator("ADA@example.com", ada.id);
    // A second claim of the same address by someone else changes nothing.
    await store.claimAdministrator("ada@example.com", "u-eve");
    assert.equal(await store.isAdministrator(ada.id), true);
    assert.equal(await store.isAdministrator("u-eve"), false);
    assert.deepEqual(plain(await store.administrators()), [{ email: "ada@example.com", userId: ada.id, addedAt: 5 }]);
  });

  test(`${name}: a person's agent is one account bound to them, renamed and never handed to another (WA1)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    const account = { workspace: "default", id: "agent-1", person: ada.id, name: "Mochi", createdAt: 10, updatedAt: 10 };
    assert.equal(await store.putAgentAccount(account), true);
    assert.equal(await store.putAgentAccount({ ...account, id: "agent-2" }), false, "a person has one agent");
    assert.equal(await store.putAgentAccount({ ...account, person: "u-grace", name: "Taken" }), false, "an agent is never another person's");
    assert.equal(await store.putAgentAccount({ ...account, name: "Pixel", updatedAt: 20 }), true);
    const kept = { ...account, name: "Pixel", personName: "Ada", updatedAt: 20 };
    assert.deepEqual(plain(await store.agentAccount("default", "agent-1")), kept);
    assert.deepEqual(plain(await store.agentAccountOf("default", ada.id)), kept);
    assert.equal(await store.agentAccount("other", "agent-1"), undefined);
    assert.equal(await store.agentAccountOf("default", "u-grace"), undefined);
    assert.deepEqual(plain(await store.agentAccounts("default")), [kept]);
    // Nobody signs in as an agent: it is no user.
    assert.equal(await store.hasUser("agent-1"), false);
    assert.equal(await store.memberNamed("default", "Pixel"), false);
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putUser(ada, 1);
      await inside.link("https://issuer", "ada", ada.id);
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.equal(await store.countSignedIn(), 0);
    assert.equal(await store.userOf("https://issuer", "ada"), undefined);
  });
}

/** What every store of apps, grants and tokens must do (K1). `make` gives it with the store of accounts on the same database. */
export function appsRepositoryContract(name: string, make: () => Promise<{ apps: AppsRepository; accounts: AccountsRepository }> | { apps: AppsRepository; accounts: AccountsRepository }) {
  const app = { id: "app-1", name: "Notes app", redirectUris: ["http://127.0.0.1/callback"], createdAt: 1 };
  test(`${name}: a grant's tokens stand for its person and app until either is taken back`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    assert.deepEqual(plain(await apps.client(app.id)), app);
    assert.equal(await apps.client("nobody"), undefined);
    const grant = { id: "g-1", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read", "write"], createdAt: 2 };
    await apps.putGrant(grant);
    assert.deepEqual(plain(await apps.grantOf("default", ada.id, app.id)), grant);
    await apps.putToken("t-access", grant.id, "access", 3, 100);
    const held = await apps.token("t-access");
    assert.deepEqual(plain(held), { kind: "access", expiresAt: 100, grant, client: app, user: ada });
    await apps.touchGrant(grant.id, 4);
    assert.equal((await apps.grant(grant.id))?.usedAt, 4);
    assert.deepEqual(plain((await apps.grantsOf(ada.id)).map((entry) => [entry.grant.id, entry.client.name])), [["g-1", "Notes app"]]);
    // Taking the grant back ends its tokens with it, and it is no longer among the person's grants.
    await apps.revokeGrant(grant.id, 5);
    assert.equal((await apps.token("t-access"))?.revokedAt, 5);
    assert.equal((await apps.grant(grant.id))?.revokedAt, 5);
    assert.deepEqual(await apps.grantsOf(ada.id), []);
    // Granted again, the same row stands once more, as it is given.
    await apps.putGrant({ ...grant, scopes: ["read"], createdAt: 6 });
    assert.deepEqual(plain(await apps.grant(grant.id)), { ...grant, scopes: ["read"], createdAt: 6 });
    await apps.putToken("t-refresh", grant.id, "refresh", 6, 200);
    await apps.revokeToken("t-refresh", 7);
    assert.equal((await apps.token("t-refresh"))?.revokedAt, 7);
  });

  test(`${name}: a code changes state once, from the state it is expected in, and runs out`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    await apps.putCode({ id: "c-1", kind: "device", clientId: app.id, scopes: ["read"], userCode: "ABCD-EFGH", state: "pending", createdAt: 1, expiresAt: 50 });
    assert.equal((await apps.codeByUserCode("ABCD-EFGH"))?.id, "c-1");
    await apps.putGrant({ id: "g-2", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 2 });
    assert.equal(await apps.moveCode("c-1", "pending", "approved", "g-2"), true);
    assert.equal(await apps.moveCode("c-1", "pending", "denied"), false);
    await apps.pollCode("c-1", 3);
    assert.deepEqual(plain(await apps.code("c-1")), {
      id: "c-1", kind: "device", clientId: app.id, scopes: ["read"], userCode: "ABCD-EFGH", state: "approved", grantId: "g-2", createdAt: 1, expiresAt: 50, polledAt: 3,
    });
    assert.equal(await apps.moveCode("c-1", "approved", "used"), true);
    assert.equal(await apps.moveCode("c-1", "approved", "used"), false);
    await apps.sweep(60);
    assert.equal(await apps.code("c-1"), undefined);
  });

  test(`${name}: an organization's word on an app, and the apps its people use`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    await apps.putClient({ ...app, id: "app-2", name: "Calendar app" });
    assert.deepEqual(await apps.clientsIn("default"), []);
    await apps.putGrant({ id: "g-3", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 2 });
    await apps.setPolicy("default", "app-2", "blocked", ada.id, 3);
    assert.equal(await apps.policy("default", "app-2"), "blocked");
    assert.deepEqual(plain((await apps.clientsIn("default")).map((entry) => [entry.client.name, entry.policy ?? null, entry.people])),
      [["Calendar app", "blocked", 0], ["Notes app", null, 1]]);
    await apps.setPolicy("default", "app-2", undefined, ada.id, 4);
    assert.equal(await apps.policy("default", "app-2"), undefined);
  });

  test(`${name}: a service account is a user by name, a client and a grant of its own, kept apart from people's apps (K6)`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    await apps.putGrant({ id: "g-ada", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 2 });
    const account = {
      id: "sa-1", workspace: "default", name: "Invoices import", purpose: "Brings invoices in", responsible: ada.id, scopes: ["read", "write"], grantId: "g-sa",
      state: "active" as const, version: 1, createdBy: ada.id, createdAt: 3,
    };
    await apps.atomically((store) => store.createServiceAccount(account));
    const kept = await apps.serviceAccount("sa-1");
    assert.deepEqual(plain(kept), { ...account, workspaceName: kept!.workspaceName, responsibleName: "Ada" });
    assert.ok(kept!.workspaceName, "its organization's name is read with it");
    assert.equal(await apps.serviceAccount("nobody"), undefined);
    assert.deepEqual((await apps.serviceAccountsIn("default")).map((entry) => entry.id), ["sa-1"]);
    assert.deepEqual(await apps.serviceAccountsIn("elsewhere"), []);
    assert.equal(await accounts.hasUser("sa-1"), true);
    assert.equal(await accounts.countSignedIn(), 0, "it is nobody who signed in");
    // Its client and its grant are not among the apps people use, nor among a person's grants.
    assert.deepEqual((await apps.clientsIn("default")).map((entry) => entry.client.name), ["Notes app"]);
    assert.deepEqual(await apps.grantsOf("sa-1"), []);
    assert.deepEqual(await apps.grantsIn("default", "sa-1", "", 10), []);
    assert.deepEqual((await apps.grantsOf(ada.id)).map((entry) => [entry.grant.id, Boolean(entry.workspaceName)]), [["g-ada", true]]);
    assert.deepEqual(plain(await apps.grant("g-sa")), { id: "g-sa", workspace: "default", userId: "sa-1", clientId: "sa-1", scopes: ["read", "write"], createdAt: 3 });

    // A change is stored against the version it was read at, and the name and the scopes follow.
    assert.equal(await apps.updateServiceAccount({ ...account, name: "Invoices", scopes: ["read"], state: "disabled" }, 2), false);
    assert.equal(await apps.updateServiceAccount({ ...account, name: "Invoices", scopes: ["read"], state: "disabled" }, 1), true);
    const changed = await apps.serviceAccount("sa-1");
    assert.deepEqual([changed!.name, changed!.scopes, changed!.state, changed!.version], ["Invoices", ["read"], "disabled", 2]);
    assert.deepEqual((await apps.grant("g-sa"))!.scopes, ["read"]);
    assert.equal((await apps.client("sa-1"))!.name, "Invoices");

    // A token says that it is a service account's, with the account's state, and ends with all of the grant's.
    await apps.putToken("t-sa", "g-sa", "access", 4, 100, "cr-1");
    assert.deepEqual(plain((await apps.token("t-sa"))!.service), { state: "disabled", workspaceName: kept!.workspaceName });
    await apps.putToken("t-ada", "g-ada", "access", 4, 100);
    assert.equal((await apps.token("t-ada"))!.service, undefined);
    await apps.touchGrant("g-sa", 5);
    assert.equal((await apps.serviceAccount("sa-1"))!.usedAt, 5);
    await apps.revokeTokensOf("g-sa", 6);
    assert.equal((await apps.token("t-sa"))!.revokedAt, 6);
    assert.equal((await apps.grant("g-sa"))!.revokedAt, undefined, "the grant itself stands");
  });

  test(`${name}: a credential is kept without its secret, ends with its overlap, and takes its tokens with it when revoked (K6)`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.createServiceAccount({
      id: "sa-2", workspace: "default", name: "Build", purpose: "Builds", responsible: ada.id, scopes: ["read"], grantId: "g-sa2", state: "active", version: 1, createdBy: ada.id, createdAt: 1,
    });
    const first = { id: "cr-1", accountId: "sa-2", kind: "secret" as const, secretHash: "aa".repeat(32), createdBy: ada.id, createdAt: 10 };
    const key = { id: "cr-2", accountId: "sa-2", kind: "key" as const, publicKey: "{\"kty\":\"OKP\"}", algorithm: "EdDSA", createdBy: ada.id, createdAt: 20 };
    await apps.putServiceCredential(first);
    await apps.putServiceCredential(key);
    assert.deepEqual(plain(await apps.serviceCredentials("sa-2")), [key, first]);
    await apps.touchServiceCredential("cr-1", 30);
    assert.equal((await apps.serviceCredentials("sa-2"))[1].usedAt, 30);

    // Rotation: every credential but the new one gets an end, and so do the tokens made with them.
    await apps.putToken("t-old", "g-sa2", "access", 30, 5000, "cr-1");
    await apps.putToken("t-short", "g-sa2", "access", 30, 900, "cr-1");
    await apps.putToken("t-new", "g-sa2", "access", 30, 5000, "cr-2");
    await apps.expireServiceCredentials("sa-2", "cr-2", 1000);
    assert.deepEqual((await apps.serviceCredentials("sa-2")).map((entry) => [entry.id, entry.expiresAt ?? null]), [["cr-2", null], ["cr-1", 1000]]);
    assert.deepEqual([(await apps.token("t-old"))!.expiresAt, (await apps.token("t-short"))!.expiresAt, (await apps.token("t-new"))!.expiresAt], [1000, 900, 5000]);
    // An end that is sooner already is kept.
    await apps.expireServiceCredentials("sa-2", "cr-2", 2000);
    assert.equal((await apps.serviceCredentials("sa-2"))[1].expiresAt, 1000);

    // Revoking one credential ends its tokens and no other's; revoking all ends the rest.
    assert.deepEqual(await apps.revokeServiceCredentials("sa-2", "cr-1", 40), ["cr-1"]);
    assert.deepEqual(await apps.revokeServiceCredentials("sa-2", "cr-1", 41), []);
    assert.equal((await apps.token("t-old"))!.revokedAt, 40);
    assert.equal((await apps.token("t-new"))!.revokedAt, undefined);
    assert.deepEqual((await apps.serviceCredentials("sa-2")).map((entry) => entry.id), ["cr-2"]);
    assert.deepEqual(await apps.revokeServiceCredentials("sa-2", undefined, 50), ["cr-2"]);
    assert.equal((await apps.token("t-new"))!.revokedAt, 50);
    assert.deepEqual(await apps.serviceCredentials("sa-2"), []);
  });

  test(`${name}: failed attempts are counted under a key until they are cleared or grow old, and an assertion is taken once (K6)`, async () => {
    const { apps } = await make();
    assert.equal(await apps.credentialAttempts("account:a"), undefined);
    assert.equal(await apps.failCredentialAttempt("account:a", 100, 0), 1);
    assert.equal(await apps.failCredentialAttempt("account:a", 200, 0), 2);
    assert.equal(await apps.failCredentialAttempt("address:b", 200, 0), 1);
    await apps.blockCredentialAttempts("account:a", 900);
    assert.deepEqual(plain(await apps.credentialAttempts("account:a")), { failures: 2, lastAt: 200, blockedUntil: 900 });
    // A failure long after the last starts the count again.
    assert.equal(await apps.failCredentialAttempt("account:a", 5000, 4000), 1);
    await apps.clearCredentialAttempts("account:a");
    assert.equal(await apps.credentialAttempts("account:a"), undefined);
    assert.equal((await apps.credentialAttempts("address:b"))!.failures, 1);

    assert.equal(await apps.useAssertion("j-1", 1000), true);
    assert.equal(await apps.useAssertion("j-1", 1000), false);
    assert.equal(await apps.useAssertion("j-2", 1000), true);
    // What ran out is swept, and a count a day past its last failure with it.
    await apps.sweep(1001);
    assert.equal(await apps.useAssertion("j-1", 2000), true);
    await apps.sweep(200 + 24 * 60 * 60 * 1000);
    assert.equal(await apps.credentialAttempts("address:b"), undefined);
  });
}
