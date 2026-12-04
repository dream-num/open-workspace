import assert from "node:assert/strict";
import { test } from "node:test";
import type { User } from "@open-workspace/core/api";
import type { AppsRepository } from "./apps-repository.ts";
import type { AccountsRepository } from "./repository.ts";
import type { BrowsersRepository, StoredApproval, StoredBrowserKey } from "./browsers-repository.ts";
import type { SsoProvidersRepository, StoredSsoProvider } from "./sso-repository.ts";

/*
 * What every store of accounts and sessions must do, as tests. Each database's implementation runs them
 * (platform/database).
 */

const ada: User = { id: "u-ada", name: "Ada", email: "ada@example.com" };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

export function accountsRepositoryContract(name: string, make: () => AccountsRepository | Promise<AccountsRepository>) {
  test(`${name}: an address is answered with the accounts that hold it verified, whatever its letter case`, async () => {
    const store = await make();
    await store.putUser({ id: "u-addr-1", name: "Grace", email: "Grace@Example.com" }, 1, true);
    await store.putUser({ id: "u-addr-2", name: "Unproved", email: "mallory@example.com" }, 1, false);
    await store.putUser({ id: "u-addr-3", name: "Grace again", email: "grace@example.com" }, 1, true);
    const found = await store.verifiedAccounts(["GRACE@example.com", "mallory@example.com", "nobody@example.com", " grace@example.com "]);
    assert.deepEqual([...found.entries()], [["grace@example.com", ["u-addr-1", "u-addr-3"]]]);
    assert.deepEqual([...(await store.verifiedAccounts([])).entries()], []);
  });
  test(`${name}: an account of the workspace's own has one address, a password hash, passkeys and a second step (K7)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.putUser({ id: "u-eve", name: "Eve" }, 1);
    assert.equal(await store.createOwnAccount("Ada@Example.com", ada.id, 2), true);
    assert.equal(await store.createOwnAccount("ada@example.com", "u-eve", 3), false, "an address is one account's");
    assert.deepEqual(await store.ownAccount("ADA@example.com"), { userId: ada.id, email: "ada@example.com" });
    assert.equal(await store.ownAccountOf(ada.id), "ada@example.com");
    assert.equal(await store.ownAccount("eve@example.com"), undefined);

    assert.equal(await store.password(ada.id), undefined);
    await store.putPassword(ada.id, "scrypt:1:a:b", 5);
    await store.putPassword(ada.id, "scrypt:1:c:d", 6);
    assert.deepEqual(await store.password(ada.id), { hash: "scrypt:1:c:d", changedAt: 6 });
    await store.removePassword(ada.id);
    assert.equal(await store.password(ada.id), undefined);

    const key = { id: "cred-1", userId: ada.id, name: "Phone", publicKey: "{\"kty\":\"EC\"}", algorithm: -7, signCount: 0, transports: ["internal"], createdAt: 7 };
    await store.putPasskey(key);
    await store.putPasskey({ ...key, id: "cred-2", name: "Key", createdAt: 8 });
    assert.deepEqual(plain(await store.passkey("cred-1")), key);
    assert.equal(await store.renamePasskey("u-eve", "cred-1", "Mine"), false, "only its own person renames a passkey");
    assert.equal(await store.renamePasskey(ada.id, "cred-1", "Ada's phone"), true);
    await store.usePasskey("cred-1", 4, 9);
    assert.deepEqual(plain((await store.passkeys(ada.id)).map(({ id, name, signCount, usedAt }) => ({ id, name, signCount, usedAt }))),
      [{ id: "cred-1", name: "Ada's phone", signCount: 4, usedAt: 9 }, { id: "cred-2", name: "Key", signCount: 0 }]);
    assert.equal(await store.removePasskey("u-eve", "cred-2"), false);
    assert.equal(await store.removePasskey(ada.id, "cred-2"), true);
    assert.equal((await store.passkeys(ada.id)).length, 1);

    await store.putSecondStep(ada.id, "secret:00000000-0000-0000-0000-000000000000", undefined);
    assert.deepEqual(plain(await store.secondStep(ada.id)), { secret: "secret:00000000-0000-0000-0000-000000000000", lastStep: 0 });
    await store.putSecondStep(ada.id, "secret:00000000-0000-0000-0000-000000000000", 10);
    assert.equal(await store.takeStep(ada.id, 100), true);
    const [again, older] = await Promise.all([store.takeStep(ada.id, 100), store.takeStep(ada.id, 99)]);
    assert.deepEqual([again, older], [false, false], "a code's step is taken once, and an older one never");
    assert.equal((await store.secondStep(ada.id))?.confirmedAt, 10);
    await store.putRecoveryCodes(ada.id, ["h1", "h2", "h2"]);
    assert.equal(await store.recoveryCodesLeft(ada.id), 2);
    const [first, second] = await Promise.all([store.useRecoveryCode(ada.id, "h1", 11), store.useRecoveryCode(ada.id, "h1", 11)]);
    assert.deepEqual([first, second].sort(), [false, true]);
    assert.equal(await store.useRecoveryCode("u-eve", "h2", 11), false);
    assert.equal(await store.recoveryCodesLeft(ada.id), 1);
    await store.removeSecondStep(ada.id);
    assert.equal(await store.secondStep(ada.id), undefined);
    assert.equal(await store.recoveryCodesLeft(ada.id), 0);

    // Removing a user takes everything that hangs on them.
    await store.putPasskey({ ...key, id: "cred-3", userId: "u-eve" });
    await store.removeUser("u-eve");
    assert.equal(await store.passkey("cred-3"), undefined);
    assert.equal(await store.hasUser("u-eve"), false);
  });

  test(`${name}: a link is taken once, before it ends, and old ones are swept (K7)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    const recovery = { id: "h-recovery", kind: "recovery" as const, userId: ada.id, issuedBy: "u-admin", createdAt: 10, expiresAt: 100 };
    const setup = { id: "h-setup", kind: "setup" as const, email: "Grace@Example.com", issuedBy: "machine", createdAt: 10, expiresAt: 100 };
    await store.putAccountLink(recovery);
    await store.putAccountLink(setup);
    assert.deepEqual(plain(await store.accountLink("h-recovery", 50)), recovery);
    assert.equal(await store.accountLink("h-recovery", 100), undefined, "a link has ended at its end");
    assert.deepEqual(plain(await store.openAccountLinks("setup", { email: "grace@example.com" }, 50)), [{ ...setup, email: "grace@example.com" }]);
    assert.deepEqual(plain(await store.openAccountLinks("recovery", { userId: ada.id }, 50)).map((entry: { id: string }) => entry.id), ["h-recovery"]);
    const taken = await Promise.all([store.takeAccountLink("h-recovery", 50), store.takeAccountLink("h-recovery", 50)]);
    assert.deepEqual(taken.filter(Boolean).map((entry) => plain(entry)), [{ ...recovery, usedAt: 50 }]);
    assert.equal(await store.accountLink("h-recovery", 50), undefined);
    assert.deepEqual(await store.openAccountLinks("recovery", { userId: ada.id }, 50), []);
    assert.equal(await store.takeAccountLink("h-setup", 100), undefined, "an ended link is not taken");
    await store.sweep(200, 0);
    assert.equal(await store.takeAccountLink("h-setup", 0), undefined);
  });

  test(`${name}: sessions of a user end together but one, and the identities bound to them are listed`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.link("https://issuer", "ada", ada.id);
    assert.deepEqual(plain(await store.identitiesOf(ada.id)), [{ issuer: "https://issuer", subject: "ada" }]);
    for (const id of ["s1", "s2", "s3"]) await store.putSession(id, ada.id, 1, 100);
    await store.removeSessionsOf(ada.id, "s2");
    assert.deepEqual([await store.session("s1", 5), await store.session("s3", 5)], [undefined, undefined]);
    assert.equal((await store.session("s2", 5))?.user.id, ada.id);
    await store.removeSessionsOf(ada.id);
    assert.equal(await store.session("s2", 5), undefined);
  });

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
    assert.deepEqual(plain(await store.session("s1", 50)), { user: ada, emailVerified: true, signedInAt: 10, seenAt: 10 });
    await store.setSessionWorkspace("s1", "w-2");
    assert.equal((await store.session("s1", 50))?.workspace, "w-2");
    await store.putUser(ada, 2);
    assert.equal((await store.session("s1", 50))?.emailVerified, false, "a sign-in without a verified address unverifies it");
  });

  test(`${name}: a person's sessions are listed with their browser and last use until each ends (BP18)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.putUser({ id: "grace", name: "Grace" }, 1);
    await store.putSession("old", ada.id, 10, 100, "Mozilla/5.0 (Macintosh) Chrome/131.0 Safari/537.36");
    await store.putSession("new", ada.id, 20, 200);
    await store.putSession("ended", ada.id, 5, 30);
    await store.putSession("hers", "grace", 15, 200, "curl/8");
    await store.setSessionWorkspace("new", "w-2");
    await store.touchSession("old", 40);
    // The newest first; one that ended and another person's are not among them.
    assert.deepEqual(plain(await store.sessionsOf(ada.id, 50)), [
      { id: "new", createdAt: 20, expiresAt: 200, workspace: "w-2", seenAt: 20 },
      { id: "old", createdAt: 10, expiresAt: 100, userAgent: "Mozilla/5.0 (Macintosh) Chrome/131.0 Safari/537.36", seenAt: 40 },
    ]);
    assert.equal((await store.session("old", 50))?.seenAt, 40);
    await store.removeSession("new");
    assert.deepEqual((await store.sessionsOf(ada.id, 50)).map((entry) => entry.id), ["old"]);
    assert.deepEqual(await store.sessionsOf(ada.id, 100), []);
    assert.deepEqual(await store.sessionsOf("nobody", 50), []);
  });

  test(`${name}: a member's sign-out is a time per organization that only moves forward (BP18)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    assert.equal(await store.signedOutAt("default", ada.id), undefined);
    await store.signOut("default", ada.id, 40);
    await store.signOut("default", ada.id, 30);
    assert.equal(await store.signedOutAt("default", ada.id), 40);
    await store.signOut("default", ada.id, 50);
    assert.equal(await store.signedOutAt("default", ada.id), 50);
    // It is that organization's and that member's alone.
    assert.equal(await store.signedOutAt("default", "grace"), undefined);
    assert.equal(await store.signedOutAt("elsewhere", ada.id), undefined);
  });

  test(`${name}: a session says how its person signed in, and a passkey whether it may be synced (BP18)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.putSession("plain", ada.id, 10, 100);
    await store.putSession("strong", ada.id, 10, 100, undefined, "code");
    assert.equal((await store.session("plain", 50))?.method, undefined);
    assert.equal((await store.session("strong", 50))?.method, "code");
    await store.setSessionMethod("plain", "key");
    assert.equal((await store.session("plain", 50))?.method, "key");
    assert.deepEqual((await store.sessionsOf(ada.id, 50)).map((entry) => [entry.id, entry.method]).sort(), [["plain", "key"], ["strong", "code"]]);
    assert.equal(await store.ownAccountSince(ada.id), undefined);
    assert.equal(await store.createOwnAccount("ada@example.com", ada.id, 7), true);
    assert.equal(await store.ownAccountSince(ada.id), 7);
    const key = { userId: ada.id, publicKey: "{}", algorithm: -7, signCount: 0, transports: ["usb"], createdAt: 8 };
    await store.putPasskey({ ...key, id: "hardware", name: "Key", backupEligible: false });
    await store.putPasskey({ ...key, id: "synced", name: "Phone", backupEligible: true });
    await store.putPasskey({ ...key, id: "older", name: "Before" });
    assert.deepEqual((await store.passkeys(ada.id)).map((entry) => [entry.id, entry.backupEligible]).sort(), [["hardware", false], ["older", undefined], ["synced", true]]);
    assert.equal((await store.passkey("hardware"))?.backupEligible, false);
  });

  test(`${name}: a password keeps its length, and the ones it replaced, the latest first and no more than the policy compares (BP18)`, async () => {
    const store = await make();
    await store.putUser(ada, 1);
    await store.putPassword(ada.id, "h1", 10);
    assert.deepEqual(plain(await store.password(ada.id)), { hash: "h1", changedAt: 10 });
    await store.notePasswordLength(ada.id, 14);
    assert.equal((await store.password(ada.id))?.length, 14);
    // A rehash of the same password, at its own time, keeps no history and its length.
    await store.putPassword(ada.id, "h1-rehashed", 10);
    assert.deepEqual(await store.passwordHistory(ada.id), []);
    assert.equal((await store.password(ada.id))?.length, 14);
    await store.putPassword(ada.id, "h2", 20, 16);
    await store.putPassword(ada.id, "h3", 30, 18);
    assert.deepEqual(plain(await store.password(ada.id)), { hash: "h3", changedAt: 30, length: 18 });
    assert.deepEqual(await store.passwordHistory(ada.id), ["h2", "h1-rehashed"]);
    // Removing a password retires its hash into the history too, even at the same timestamp, so removal cannot bypass reuse.
    await store.removePassword(ada.id, 30);
    assert.equal(await store.password(ada.id), undefined);
    assert.deepEqual(await store.passwordHistory(ada.id), ["h3", "h2", "h1-rehashed"]);
    await store.removePassword(ada.id, 31);
    assert.deepEqual(await store.passwordHistory(ada.id), ["h3", "h2", "h1-rehashed"]);
    for (let index = 0; index < 30; index++) await store.putPassword(ada.id, `x${index}`, 100 + index, 12);
    const kept = await store.passwordHistory(ada.id);
    assert.equal(kept.length, 24);
    assert.equal(kept[0], "x28");
    // Removing after a full history retires the current hash and prunes to the 24 most recent.
    await store.removePassword(ada.id, 200);
    const afterRemove = await store.passwordHistory(ada.id);
    assert.equal(afterRemove.length, 24);
    assert.deepEqual([afterRemove[0], afterRemove[1]], ["x29", "x28"]);
    assert.equal(await store.passwordHistory("grace").then((list) => list.length), 0);
  });

  test(`${name}: a sign-in attempt is handed out once, and old ones are swept`, async () => {
    const store = await make();
    const attempt = { state: "st", method: "oidc", memo: "{\"verifier\":\"v\"}", returnTo: "#/doc", createdAt: 5 };
    await store.putAttempt(attempt);
    await store.putAttempt({ ...attempt, state: "old", createdAt: 1 });
    assert.deepEqual(await store.attempt("st"), attempt);
    const [first, second] = await Promise.all([store.takeAttempt("st"), store.takeAttempt("st")]);
    assert.deepEqual([first, second].filter(Boolean), [attempt]);
    assert.equal(await store.attempt("st"), undefined);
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
    // Its person pauses and resumes it (AGP-041): the account says since when, and keeps its name.
    assert.equal(await store.pauseAgentAccount(account.workspace, account.person, 30, 30), true);
    assert.equal(await store.pauseAgentAccount(account.workspace, account.person, 31, 31), false, "it is paused already");
    assert.deepEqual([(await store.agentAccountOf(account.workspace, account.person))?.pausedAt, (await store.agentAccount(account.workspace, account.id))?.name], [30, "Pixel"]);
    assert.equal(await store.pauseAgentAccount(account.workspace, account.person, undefined, 40), true);
    assert.equal((await store.agentAccountOf(account.workspace, account.person))?.pausedAt, undefined);
    assert.equal(await store.pauseAgentAccount(account.workspace, "u-nobody", 50, 50), false, "someone without an agent has none to pause");
    const kept = { ...account, name: "Pixel", personName: "Ada", updatedAt: 40 };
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
  test(`${name}: resource items belong to their parent grant and a single use is marked exactly once`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    const grant = { id: "g-items", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 2 };
    await apps.putGrant(grant);
    await apps.putToken("item-token", grant.id, "access", 2, 100);
    const first = { id: "item-a", grant: grant.id, acts: ["read"], resource: { kind: "file" },
      audience: ["team"], confirm: false, source: "consent" as const, grantedBy: ada.id, createdAt: 3 };
    const second = { ...first, id: "item-b", resource: { kind: "file", id: "sheet" }, expiresAt: 90 };
    await apps.putGrantItem(first, true);
    await apps.putGrantItem(second);
    assert.deepEqual(await apps.grantItems(grant.id), [first, second]);
    assert.deepEqual(await apps.grantItemsOf(ada.id, "default", app.id), [first, second]);
    assert.deepEqual(await apps.grantItemsOf(ada.id, "elsewhere"), []);
    assert.deepEqual((await Promise.all([apps.touchGrantItem(first.id, 4), apps.touchGrantItem(first.id, 4)])).sort(), [false, true]);
    assert.equal(await apps.revokeGrantItem(first.id, 5), false);
    assert.equal((await apps.token("item-token"))?.revokedAt, undefined);
    assert.equal(await apps.touchGrantItem(second.id, 90), false);
    await apps.revokeGrant(grant.id, 6);
    assert.deepEqual(await apps.grantItems(grant.id), [{ ...first, usedAt: 4, revokedAt: 4 }, { ...second, revokedAt: 6 }]);
  });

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
    // A token says when its person approved the sign-in it descends from, whenever the token itself was made (BP18).
    await apps.putToken("t-descended", grant.id, "access", 8, 300, undefined, undefined, 3);
    assert.equal((await apps.token("t-descended"))?.signedInAt, 3);
    assert.equal((await apps.token("t-refresh"))?.signedInAt, undefined);
    // Ending a grant's tokens as run out leaves the revoked one as it was, and counts only those that still stood.
    await apps.putToken("t-standing", grant.id, "refresh", 8, 300);
    assert.equal(await apps.expireTokensOf(grant.id, 50), 2);
    assert.deepEqual([(await apps.token("t-descended"))?.expiresAt, (await apps.token("t-standing"))?.expiresAt, (await apps.token("t-standing"))?.revokedAt], [50, 50, undefined]);
    assert.deepEqual([(await apps.token("t-refresh"))?.expiresAt, (await apps.token("t-refresh"))?.revokedAt], [200, 7]);
    assert.equal(await apps.expireTokensOf(grant.id, 60), 0);
    // A grant keeps the latest sign-in of its app, whatever becomes of the tokens made from it.
    assert.equal(await apps.lastSignInOf(grant.id), undefined);
    await apps.noteSignIn(grant.id, 65);
    await apps.noteSignIn(grant.id, 40);
    assert.equal(await apps.lastSignInOf(grant.id), 65);
    assert.equal(await apps.lastSignInOf("no-grant"), undefined);
  });

  test(`${name}: a terminal's trust is kept for one device sign-in and carried by the tokens issued for it alone`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    const grant = { id: "g-trust", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read", "write"], createdAt: 2 };
    await apps.putGrant(grant);
    const trust = { id: "tr-1", grant: grant.id, startedAt: 3, until: 500 };
    await apps.putTrust(trust, "code-1");
    assert.deepEqual(await apps.trustOfCode("code-1"), trust);
    assert.deepEqual(await apps.trust("tr-1"), trust);
    assert.equal(await apps.trustOfCode("code-2"), undefined);
    // A token issued under it carries it; another token of the same grant does not.
    await apps.putToken("t-trusted", grant.id, "access", 3, 100, undefined, trust.id);
    await apps.putToken("t-plain", grant.id, "access", 3, 100);
    assert.deepEqual((await apps.token("t-trusted"))?.trust, trust);
    assert.equal((await apps.token("t-plain"))?.trust, undefined);
    assert.deepEqual((await apps.grantsOf(ada.id)).find((entry) => entry.grant.id === grant.id)?.trust, trust);
    // Writing the grant again, as approving more scopes does, keeps the trust; ending it answers what stood.
    await apps.putGrant({ ...grant, scopes: ["read"] });
    assert.deepEqual(await apps.trust("tr-1"), trust);
    assert.deepEqual(await apps.endTrusts(grant.id, 7), [trust]);
    assert.deepEqual(await apps.endTrusts(grant.id, 8), []);
    assert.deepEqual((await apps.token("t-trusted"))?.trust, { ...trust, endedAt: 7 });
    assert.equal((await apps.grantsOf(ada.id)).find((entry) => entry.grant.id === grant.id)?.trust, undefined);
    // Ended for the whole organization, as turning trust off does, only that organization's are.
    await apps.putTrust({ id: "tr-3", grant: grant.id, startedAt: 8, until: 800 }, "code-3");
    assert.deepEqual(await apps.endTrustsIn("elsewhere", 9), []);
    assert.deepEqual(await apps.endTrustsIn("default", 9), [{ id: "tr-3", grant: grant.id, startedAt: 8, until: 800, app: app.id }]);
    assert.equal((await apps.trust("tr-3"))?.endedAt, 9);
    assert.deepEqual(await apps.endTrustsIn("default", 9), []);
    // Revoked, the grant's trusts end with it.
    await apps.putTrust({ id: "tr-2", grant: grant.id, startedAt: 9, until: 900 }, "code-2");
    await apps.revokeGrant(grant.id, 10);
    assert.equal((await apps.trust("tr-2"))?.endedAt, 10);
  });

  test(`${name}: a code changes state once, from the state it is expected in, and runs out`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1);
    await apps.putClient(app);
    await apps.putCode({ id: "c-1", kind: "device", clientId: app.id, scopes: ["read"], userCode: "ABCD-EFGH", state: "pending", createdAt: 1, expiresAt: 50 });
    assert.equal((await apps.codeByUserCode("ABCD-EFGH"))?.id, "c-1");
    await apps.putGrant({ id: "g-2", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 2 });
    assert.equal(await apps.moveCode("c-1", "pending", "approved", "g-2", 7), true);
    // The approval's time is kept with it (BP18), and a later move does not take it away.
    assert.equal((await apps.code("c-1"))?.approvedAt, 7);
    assert.equal(await apps.moveCode("c-1", "pending", "denied"), false);
    await apps.pollCode("c-1", 3);
    assert.deepEqual(plain(await apps.code("c-1")), {
      id: "c-1", kind: "device", clientId: app.id, scopes: ["read"], userCode: "ABCD-EFGH", state: "approved", grantId: "g-2", createdAt: 1, expiresAt: 50, polledAt: 3, approvedAt: 7,
    });
    assert.equal(await apps.moveCode("c-1", "approved", "used"), true);
    assert.equal((await apps.code("c-1"))?.approvedAt, 7);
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

  test(`${name}: a sign-in app is a client of its organization, changed by version, and removed with its grants and tokens (K8)`, async () => {
    const { apps, accounts } = await make();
    await accounts.putUser(ada, 1, true);
    await apps.putClient(app);
    const wiki = {
      id: "sso-1", workspace: "default", name: "Team wiki", uri: "https://wiki.example.com", redirectUris: ["https://wiki.example.com/callback"],
      logoutUris: ["https://wiki.example.com/"], claims: ["profile", "email"], secretHash: "bb".repeat(32), secretSetAt: 2, state: "active" as const, version: 1,
      createdBy: ada.id, createdAt: 2,
    };
    await apps.atomically((store) => store.createSsoApp(wiki));
    const made = await apps.ssoApp("sso-1");
    assert.deepEqual(plain(made), { ...wiki, workspaceName: made!.workspaceName, people: 0 });
    assert.ok(made!.workspaceName, "its organization's name is read with it");
    assert.deepEqual(plain(await apps.client("sso-1")), { id: "sso-1", name: "Team wiki", uri: "https://wiki.example.com", redirectUris: wiki.redirectUris, createdAt: 2 });
    assert.equal(await apps.ssoApp(app.id), undefined, "an app that registered itself is not a sign-in app");
    assert.deepEqual((await apps.ssoAppsIn("default")).map((entry) => entry.id), ["sso-1"]);
    assert.deepEqual(await apps.ssoAppsIn("elsewhere"), []);

    // A person's grant to it is theirs to see; it is not among the apps the organization trusts or blocks.
    await apps.putGrant({ id: "g-sso", workspace: "default", userId: ada.id, clientId: "sso-1", scopes: ["openid", "email"], createdAt: 3 });
    await apps.putGrant({ id: "g-app", workspace: "default", userId: ada.id, clientId: app.id, scopes: ["read"], createdAt: 3 });
    assert.deepEqual((await apps.clientsIn("default")).map((entry) => entry.client.id), [app.id]);
    assert.deepEqual((await apps.grantsOf(ada.id)).map((entry) => entry.grant.id).sort(), ["g-app", "g-sso"]);
    await apps.touchGrant("g-sso", 7);
    assert.deepEqual([(await apps.ssoApp("sso-1"))!.people, (await apps.ssoApp("sso-1"))!.usedAt], [1, 7]);

    // A code carries the nonce and the time of signing in; a token says it is a sign-in app's and whether the address was verified.
    await apps.putCode({ id: "c-sso", kind: "code", clientId: "sso-1", scopes: ["openid"], redirectUri: wiki.redirectUris[0], challenge: "ch", state: "approved", grantId: "g-sso",
      createdAt: 4, expiresAt: 50, nonce: "n-0S6", authTime: 3 });
    assert.deepEqual([(await apps.code("c-sso"))!.nonce, (await apps.code("c-sso"))!.authTime], ["n-0S6", 3]);
    await apps.putToken("t-sso", "g-sso", "access", 5, 100);
    await apps.putToken("t-app", "g-app", "access", 5, 100);
    const held = await apps.token("t-sso");
    assert.deepEqual([held!.signIn, held!.emailVerified, held!.client.id], [true, true, "sso-1"]);
    assert.equal((await apps.token("t-app"))!.signIn, undefined);

    // A change is kept against the version it was read at, and the client follows.
    const changed = { ...wiki, name: "Wiki", uri: undefined, redirectUris: ["https://wiki.example.com/oidc"], logoutUris: [], claims: ["profile"], secretHash: undefined, state: "disabled" as const };
    assert.equal(await apps.updateSsoApp(changed, 2), false);
    assert.equal(await apps.updateSsoApp(changed, 1), true);
    const kept = await apps.ssoApp("sso-1");
    assert.deepEqual(plain([kept!.name, kept!.uri, kept!.redirectUris, kept!.logoutUris, kept!.claims, kept!.secretHash, kept!.state, kept!.version]),
      ["Wiki", null, ["https://wiki.example.com/oidc"], [], ["profile"], null, "disabled", 2]);
    assert.deepEqual((await apps.client("sso-1"))!.redirectUris, ["https://wiki.example.com/oidc"]);

    // Removing it takes its grants, codes and tokens, and no other app's.
    assert.equal(await apps.removeSsoApp(app.id), false, "an app that registered itself is not removed here");
    assert.ok(await apps.grant("g-app"));
    assert.equal(await apps.removeSsoApp("sso-1"), true);
    assert.equal(await apps.removeSsoApp("sso-1"), false);
    assert.deepEqual([await apps.ssoApp("sso-1"), await apps.client("sso-1"), await apps.grant("g-sso"), await apps.code("c-sso"), await apps.token("t-sso")],
      [undefined, undefined, undefined, undefined, undefined]);
    assert.ok(await apps.token("t-app"));
  });

  test(`${name}: signing keys are published until withdrawn or long retired, and dropping one answers its sealed reference (K8)`, async () => {
    const { apps } = await make();
    const key = (kid: string, signsFrom: number) => ({ kid, algorithm: "RS256", publicKey: `{"kid":"${kid}"}`, privateKey: `secret:${kid}`, createdAt: signsFrom - 1, signsFrom });
    await apps.putSigningKey(key("k-2", 20));
    await apps.putSigningKey(key("k-1", 10));
    await apps.putSigningKey(key("k-3", 90));
    assert.deepEqual(plain(await apps.signingKeys()), [key("k-1", 10), key("k-2", 20), key("k-3", 90)]);
    // k-2 takes over at 30: k-1 retires then, and k-3, which signs only later, does not.
    await apps.retireSigningKeys("k-2", 30);
    assert.deepEqual((await apps.signingKeys()).map((entry) => [entry.kid, entry.retiredAt ?? null]), [["k-1", 30], ["k-2", null], ["k-3", null]]);
    await apps.retireSigningKeys("k-2", 40);
    assert.equal((await apps.signingKeys())[0].retiredAt, 30, "a retired key keeps when it retired");
    assert.deepEqual(await apps.dropSigningKeys(29), []);
    assert.deepEqual(await apps.dropSigningKeys(30), ["secret:k-1"]);
    // Withdrawing takes every other key out of the published set at once, and they are dropped next.
    assert.deepEqual(await apps.withdrawSigningKeys("k-3", 50), ["k-2"]);
    assert.deepEqual((await apps.signingKeys()).map((entry) => entry.kid), ["k-3"]);
    assert.deepEqual(await apps.dropSigningKeys(0), ["secret:k-2"]);
    assert.deepEqual((await apps.signingKeys()).map((entry) => entry.kid), ["k-3"]);
  });
}

/** What every store of approved browsers must do (EN2): run on both databases in platform/database. */
export function browsersRepositoryContract(name: string, make: () => Promise<{ accounts: AccountsRepository; browsers: BrowsersRepository }> | { accounts: AccountsRepository; browsers: BrowsersRepository }) {
  const key = (change: Partial<StoredBrowserKey> = {}): StoredBrowserKey => ({
    id: "thumb-1", user: ada.id, jwk: "{\"kty\":\"EC\"}", hardware: false, name: "Chrome", system: "Windows", createdAt: 10, verifiedAt: 10, ...change,
  });
  test(`${name}: a browser's key is its person's, renewed by WebAuthn and proofs, and revoked for good with its approvals (EN2)`, async () => {
    const { accounts, browsers } = await make();
    await accounts.putUser(ada, 1);
    await accounts.putUser({ id: "u-eve", name: "Eve" }, 1);
    assert.equal(await browsers.putKey(key()), true);
    assert.equal(await browsers.putKey(key({ user: "u-eve", name: "Stolen" })), false, "a key is its first person's");
    assert.equal(await browsers.putKey(key({ name: "Chrome 140", verifiedAt: 20 })), true);
    assert.deepEqual(plain(await browsers.key("thumb-1")), key({ name: "Chrome 140", verifiedAt: 20 }));
    await browsers.verified("thumb-1", 30);
    await browsers.proved("thumb-1", 40_000);
    await browsers.proved("thumb-1", 41_000);
    assert.deepEqual(plain(await browsers.key("thumb-1")), key({ name: "Chrome 140", verifiedAt: 30, provedAt: 40_000 }), "a proof within seconds of the last is not written");
    await browsers.putKey(key({ id: "thumb-2", hardware: true, createdAt: 11 }));
    assert.deepEqual((await browsers.keysOf(ada.id)).map((entry) => [entry.id, entry.hardware]), [["thumb-1", false], ["thumb-2", true]]);

    const approval = (change: Partial<StoredApproval> = {}): StoredApproval => ({
      id: "a1", workspace: "default", user: ada.id, key: "thumb-1", place: { type: "drive.file", id: "finance" }, state: "pending", requestedAt: 50, ...change,
    });
    await browsers.putApproval(approval());
    await browsers.putApproval(approval({ id: "a2", place: { type: "drive.file", id: "legal" }, requestedAt: 51 }));
    await browsers.putApproval(approval({ id: "a3", key: "thumb-2", requestedAt: 52 }));
    await browsers.putApproval(approval({ id: "a1-again", state: "approved", decidedBy: "hedy", decidedAt: 60, expiresAt: 1000 }));
    assert.deepEqual(plain(await browsers.approvals({ key: "thumb-1" })), [
      approval({ state: "approved", decidedBy: "hedy", decidedAt: 60, expiresAt: 1000 }), approval({ id: "a2", place: { type: "drive.file", id: "legal" }, requestedAt: 51 }),
    ], "one approval per organization, key and place, changed in place");
    assert.equal((await browsers.approvals({ user: ada.id })).length, 3);
    assert.equal((await browsers.approvals({ workspace: "default" })).length, 3);
    assert.deepEqual(await browsers.approvals({}), [], "an approval is found by something");

    await browsers.forgetPlace("default", "drive.file", "legal", "hedy", 70);
    assert.deepEqual((await browsers.approvals({ key: "thumb-1" })).map((entry) => [entry.place.id, entry.state]), [["finance", "approved"], ["legal", "revoked"]]);

    assert.equal(await browsers.claim("cred", "dbsc-credential", 500, 100, "thumb-1"), true);
    assert.equal(await browsers.revokeKey("thumb-1", ada.id, 80), true);
    assert.equal(await browsers.revokeKey("thumb-1", ada.id, 81), false);
    assert.deepEqual(plain(await browsers.key("thumb-1")), key({ name: "Chrome 140", verifiedAt: 30, provedAt: 40_000, revokedAt: 80, revokedBy: ada.id }));
    assert.deepEqual((await browsers.approvals({ key: "thumb-1" })).map((entry) => entry.state), ["revoked", "revoked"]);
    assert.equal(await browsers.find("cred", "dbsc-credential", 100), undefined, "its bound credentials end with it");
    assert.equal(await browsers.putKey(key({ verifiedAt: 90 })), false, "a revoked key is not taken back");
    await browsers.verified("thumb-1", 95);
    assert.equal((await browsers.key("thumb-1"))!.verifiedAt, 30);
    assert.deepEqual((await browsers.approvals({ key: "thumb-2" })).map((entry) => entry.state), ["pending"], "another key keeps its own");
  });

  test(`${name}: once-only values are taken once until they expire, and authenticators keep their counters (EN2)`, async () => {
    const { accounts, browsers } = await make();
    await accounts.putUser(ada, 1);
    assert.equal(await browsers.claim("jti-1", "proof", 200, 100), true);
    assert.equal(await browsers.claim("jti-1", "proof", 300, 150), false, "a proof seen before");
    assert.equal(await browsers.claim("jti-1", "proof", 400, 200), true, "an id is free again once its time is over");
    assert.equal(await browsers.claim("nonce-1", "nonce", 500, 100), true);
    assert.deepEqual(plain(await browsers.find("nonce-1", "nonce", 499)), { expiresAt: 500 });
    assert.equal(await browsers.find("nonce-1", "nonce", 500), undefined);
    assert.equal(await browsers.find("nonce-1", "proof", 100), undefined, "of its own kind only");
    await browsers.claim("challenge", "dbsc-challenge", 500, 100, "thumb-9");
    assert.deepEqual(plain(await browsers.take("challenge", "dbsc-challenge", 200)), { key: "thumb-9" });
    assert.equal(await browsers.take("challenge", "dbsc-challenge", 200), undefined, "taken once");
    await browsers.sweep(1000);
    assert.equal(await browsers.claim("jti-1", "proof", 2000, 1000), true);

    const authenticator = { id: "cred-1", user: ada.id, publicKey: "{}", algorithm: -7, signCount: 0, createdAt: 5 };
    await browsers.putAuthenticator(authenticator);
    await browsers.useAuthenticator("cred-1", 3, 9);
    assert.deepEqual(plain(await browsers.authenticators(ada.id)), [{ ...authenticator, signCount: 3, usedAt: 9 }]);
    assert.deepEqual(await browsers.authenticators("u-eve"), []);
  });
}

/** What every store of organization SSO providers and SAML assertion replay protection must do (BP18, ADP-060). */
export function ssoRepositoryContract(name: string, make: () => Promise<SsoProvidersRepository> | SsoProvidersRepository) {
  test(`${name}: SSO providers are scoped per organization, updated by version, discovered by domain and guard assertion replays`, async () => {
    const store = await make();
    const oidc: StoredSsoProvider = {
      id: "idp-oidc", workspace: "default", protocol: "oidc", name: "Acme Okta", enabled: true, domains: ["acme.example"],
      issuer: "https://idp.acme.example", clientId: "client-1", clientSecretRef: "secret:00000000-0000-4000-8000-000000000099",
      scopes: ["openid", "profile", "email"], version: 1, createdBy: "u-ada", createdAt: 10, updatedAt: 10,
    };
    const saml: StoredSsoProvider = {
      id: "idp-saml", workspace: "default", protocol: "saml", name: "Acme SAML", enabled: false, domains: ["acme.example", "subsidiary.example"],
      idpEntityId: "https://saml.acme.example/metadata", ssoUrl: "https://saml.acme.example/sso", certificatePem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
      version: 1, createdBy: "u-ada", createdAt: 20, updatedAt: 20,
    };
    await store.create(oidc);
    await store.create(saml);
    assert.deepEqual(plain(await store.list("default")), [oidc, saml]);
    assert.deepEqual(await store.list("elsewhere"), []);
    assert.deepEqual(plain(await store.get("idp-oidc")), oidc);
    // Only enabled providers are returned by domain discovery.
    assert.deepEqual((await store.byDomain("ACME.example")).map((entry) => entry.id), ["idp-oidc"]);
    assert.deepEqual(await store.byDomain("subsidiary.example"), []);

    // Optimistic locking on update.
    assert.equal(await store.update({ ...saml, enabled: true, updatedAt: 30 }, 2), false);
    assert.equal(await store.update({ ...saml, enabled: true, updatedAt: 30 }, 1), true);
    assert.equal((await store.get("idp-saml"))?.version, 2);
    assert.deepEqual((await store.byDomain("acme.example")).map((entry) => entry.id), ["idp-oidc", "idp-saml"]);

    // Single-use SAML assertion replay protection.
    assert.equal(await store.claimAssertion("idp-saml", "_assert-1", 500, 100), true);
    assert.equal(await store.claimAssertion("idp-saml", "_assert-1", 600, 200), false, "replayed assertion rejected");
    assert.equal(await store.claimAssertion("idp-saml", "_assert-1", 800, 500), true, "expired entry can be reclaimed");
    await store.sweepAssertions(900);
    assert.equal(await store.claimAssertion("idp-saml", "_assert-1", 1200, 900), true);

    // Tenant-scoped remove.
    assert.equal(await store.remove("elsewhere", "idp-saml"), false);
    assert.equal(await store.remove("default", "idp-saml"), true);
    assert.equal(await store.get("idp-saml"), undefined);
  });
}
