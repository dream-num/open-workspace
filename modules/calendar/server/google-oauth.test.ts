import assert from "node:assert/strict";
import { test } from "node:test";
import { instant } from "@open-workspace/intl/time";
import { caller, fixture, verifyGoogleRecovery } from "./google-oauth-testing.ts";

test("Google consent requires the initiating member, a fresh signed state, requested scopes and offline access", async () => {
  const { run, start, state, view } = await fixture();
  const response = await start(undefined, false);
  assert.doesNotMatch(state.scope, /calendar\.events/);
  await assert.rejects(run("google.finish", response, { ...caller, actor: { ...caller.actor, id: "other" } }));
  await assert.rejects(run("google.finish", { ...response, state: response.state + "x" }));
  state.at += 601_000;
  await assert.rejects(run("google.finish", response));
  const missing = await start();
  state.scope = "";
  await assert.rejects(run("google.finish", missing));
  state.offline = false;
  await assert.rejects(run("google.finish", await start()));
  assert.equal(await view(), undefined);
});

test("Google refreshes once for concurrent callers, retries one 401 and tolerates outages", async () => {
  const { run, connect, state, view, notes } = await fixture();
  const accountId = await connect();
  const list = () => run("google.list", { accountId });
  state.at += 3_550_000;
  await Promise.all([list(), list()]);
  assert.equal(state.refreshes, 1);
  assert.equal((await view()).renewedAt, instant(state.at));
  state.unauthorized = 1;
  await list();
  assert.equal(state.refreshes, 2);
  state.at += 3_600_000;
  state.outage = true;
  await assert.rejects(list());
  assert.equal((await view()).status, "connected");
  assert.equal(notes.length, 0);
  assert.doesNotMatch(JSON.stringify(await view()), /initial|fresh-|offline|test-only/);
});

test("different workers share one Google refresh even if the other would get invalid_grant", async () => {
  const { worker, run, connect, state, view, notes } = await fixture();
  const accountId = await connect();
  state.at += 3_600_000;
  let release!: () => void;
  state.wait = new Promise<void>(resolve => { release = resolve; });
  const pending = worker()("google.list", { accountId });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state.refreshes, 1);
  state.wait = undefined;
  state.revoke = true;
  const concurrent = run("google.list", { accountId });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state.refreshes, 1);
  state.revoke = false;
  release();
  await Promise.all([pending, concurrent]);
  assert.equal(state.refreshes, 1);
  assert.equal((await view()).status, "connected");
  assert.equal(notes.length, 0);
});

for (const lateFailure of [true, false]) {
  test("a stale refresh cannot replace a newer lease after a late " + (lateFailure ? "rejection" : "success"), async () => {
    const { worker, run, connect, state, view, notes } = await fixture();
    const accountId = await connect();
    state.at += 3_600_000;
    let release!: () => void;
    state.wait = new Promise<void>(resolve => { release = resolve; });
    const pending = worker()("google.list", { accountId });
    await new Promise<void>(resolve => setImmediate(resolve));
    state.at += 30_000;
    state.wait = undefined;
    await run("google.list", { accountId });
    state.revoke = lateFailure;
    release();
    await assert.rejects(pending);
    assert.equal((await view()).status, "connected");
    assert.equal(notes.length, 0);
  });
}

test("a rejected renewal notifies only the owner once and only the original Google account can resume", () => verifyGoogleRecovery());

test("manual calendar IDs cannot be rebound to an unverified Google identity and rotation clears a notice", async () => {
  const { run, start, state, notes, withdrawn, provider } = await fixture();
  const { id } = await run("externalAccount.connect", { connectionId: provider.id, externalAccountLabel: "primary",
    accessToken: "manual", userWriteEnabled: true, syncNow: false, verify: false });
  await assert.rejects(start(id));
  state.unauthorized = 1;
  await assert.rejects(run("externalAccount.sync", { accountId: id }));
  await run("externalAccount.update", { id, accessToken: "replacement", status: "connected" });
  assert.deepEqual(withdrawn, [notes[0].key]);
});

for (const action of ["externalAccount.disconnect", "provider.delete"]) {
  test(action + " withdraws a paused Google account's notice after a second 401", async () => {
    const { run, connect, state, notes, withdrawn, provider } = await fixture();
    const accountId = await connect();
    state.unauthorized = 2;
    await assert.rejects(run("google.list", { accountId }));
    assert.equal(state.refreshes, 1);
    assert.equal(notes.length, 1);
    await run(action, { id: action === "provider.delete" ? provider.id : accountId });
    assert.deepEqual(withdrawn, [notes[0].key]);
  });
}

for (const path of ["consent", "settings"]) {
  test(path + " keeps the private mirror paused across an interrupted write downgrade and a later upgrade", async () => {
    const { run, connect, calendarRepository, view } = await fixture();
    const accountId = await connect();
    await run("google.sync", { accountId, enabled: true, calendarId: "secondary" });
    const write = (enabled: boolean) => path === "consent" ? connect(accountId, enabled)
      : run("externalAccount.update", { id: accountId, userWriteEnabled: enabled });
    const transaction = calendarRepository.atomically;
    calendarRepository.atomically = async () => { throw Error("mirror unavailable"); };
    await assert.rejects(write(false), /mirror unavailable/);
    assert.equal((await view()).userWriteEnabled, false);
    assert.equal((await view()).meetingSyncEnabled, false);
    await assert.rejects(write(true), /mirror unavailable/);
    calendarRepository.atomically = transaction;
    await write(true);
    assert.equal((await view()).canWrite, true);
    assert.equal((await view()).meetingSyncEnabled, false);
    await assert.rejects(run("google.sync", { accountId }), /Enable private meeting/);
    await run("google.sync", { accountId, enabled: true });
    assert.equal((await view()).meetingSyncEnabled, true);
  });

  test("a delayed calendar selection cannot enable private sync after a change in " + path, async () => {
    const { run, connect, view, state } = await fixture();
    const accountId = await connect();
    let release!: () => void;
    state.calendarList = new Promise<void>(resolve => { release = resolve; });
    const enable = () => run("google.sync", { accountId, enabled: true, calendarId: "secondary" });
    const pending = enable();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (path === "consent") {
      await connect(accountId, false);
      await connect(accountId, true);
    } else {
      await run("externalAccount.update", { id: accountId, userWriteEnabled: false });
      await run("externalAccount.update", { id: accountId, userWriteEnabled: true });
    }
    release();
    await assert.rejects(pending, /permission changed/);
    assert.equal((await view()).meetingSyncEnabled, false);
    await enable();
    assert.equal((await view()).meetingSyncEnabled, true);
  });
}

test("turning off meeting writes during token rotation preserves the new availability credential", async () => {
  const { run, connect, view, state, notes } = await fixture();
  const accountId = await connect();
  state.at += 3_600_000;
  state.rotate = true;
  let release!: () => void;
  state.wait = new Promise<void>(resolve => { release = resolve; });
  const pending = run("externalAccount.sync", { accountId });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state.refreshes, 1);
  await run("externalAccount.update", { id: accountId, userWriteEnabled: false });
  release();
  await pending;
  state.at += 3_600_000;
  await run("externalAccount.sync", { accountId });
  assert.equal(state.refreshes, 2);
  assert.equal((await view()).canWrite, false);
  assert.equal((await view()).status, "connected");
  assert.equal(notes.length, 0);
});
