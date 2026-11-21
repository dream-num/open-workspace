import assert from "node:assert/strict";
import { test } from "node:test";
import type { User } from "@open-workspace/core/api";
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
