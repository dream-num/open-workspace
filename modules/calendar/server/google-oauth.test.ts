import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { NotificationRequest } from "@open-workspace/core/notification";
import { createTimeService, instant } from "@open-workspace/intl/time";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets, sealer } from "@open-workspace/server-core/config/secrets";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { calendarAccess } from "./access.ts";
import { coexistenceEvents, createCalendarCoexistence } from "./coexistence.ts";
import { memoryCalendarCoexistence } from "./coexistence-memory.ts";
import { memoryCalendar } from "./memory.ts";

const caller: ExecutionContext = { workspace: "test", actor: { kind: "person", id: "member", name: "Member" },
  channel: "http", scopes: ["read", "write", "admin"], requestId: "google" };

async function fixture() {
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("calendar", Object.values(coexistenceEvents));
  const secrets = sealedSecrets(memoryConfig(), sealer(randomBytes(32)));
  const calendarRepository = memoryCalendar(), repository = memoryCalendarCoexistence();
  const access = calendarAccess(calendarRepository, undefined, async () => undefined, async () => true);
  const notes: NotificationRequest[] = [], withdrawn: string[] = [];
  const state = { at: Date.UTC(2026, 11, 1), primary: "member@example.test", refreshes: 0, unauthorized: 0,
    scope: "", challenge: "", revoke: false, outage: false, offline: true, wait: undefined as Promise<void> | undefined };
  const time = createTimeService({ clock: { now: () => instant(state.at) } });
  const worker = () => {
    const service = createCalendarCoexistence({ repository, calendarRepository, access, events, time, secrets: () => secrets,
      origin: "https://ows.example.test", notifications: () => ({ catalog() {}, async notify(_, note) {
        notes.push(note);
        return { told: [...note.recipients] };
      }, async withdraw(_, key) { withdrawn.push(key); } }),
      fetch: async (url, init) => {
        if (String(url) === "https://oauth2.googleapis.com/token") {
          const form = init?.body as URLSearchParams;
          if (form.get("grant_type") === "authorization_code") {
            assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), state.challenge);
            return Response.json({ access_token: "initial", refresh_token: state.offline ? "offline" : undefined, expires_in: 3600, scope: state.scope });
          }
          assert.equal(form.get("refresh_token"), "offline");
          const generation = ++state.refreshes;
          await state.wait;
          if (state.outage) return Response.json({}, { status: 503 });
          if (state.revoke) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return Response.json({ access_token: "fresh-" + generation, expires_in: 3600 });
        }
        if (String(url).includes("/calendarList/primary")) return Response.json({ id: state.primary });
        if (state.unauthorized > 0) {
          state.unauthorized--;
          return Response.json({}, { status: 401 });
        }
        if (String(url).includes("/freeBusy")) return Response.json({ calendars: { primary: { busy: [] } } });
        if (String(url).includes("/calendarList?")) return Response.json({ items: [{ id: "secondary", summary: "Review" }] });
        return Response.json({ items: [], nextSyncToken: "cursor" });
      } });
    return async (id: string, input: Record<string, unknown> = {}, context = caller) =>
      service.capabilities.find(c => c.definition.id === "calendar." + id)!.run(input, context) as Promise<any>;
  };
  const run = worker();
  const provider = await run("provider.create", { kind: "google", displayName: "Google", enabled: true,
    orgWriteAllowed: true, clientId: "web", clientSecret: "test-only" });
  const start = async (accountId?: string, write = true) => {
    const { url } = await run("google.authorize", { connectionId: provider.id, accountId, write });
    const query = URL.parse(url)!.searchParams;
    assert.equal(query.get("access_type"), "offline");
    assert.equal(query.get("code_challenge_method"), "S256");
    assert.equal(query.get("redirect_uri"), provider.redirectUri);
    state.scope = query.get("scope")!;
    state.challenge = query.get("code_challenge")!;
    return { code: "once", state: query.get("state")! };
  };
  const connect = async (id?: string, write?: boolean) => (await run("google.finish", await start(id, write))).accountId as string;
  const view = async () => (await run("externalAccount.list")).accounts[0];
  return { run, start, connect, state, notes, withdrawn, view, worker, provider };
}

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

test("a late invalid grant from another worker cannot pause a renewed account", async () => {
  const { worker, run, connect, state, view, notes } = await fixture();
  const accountId = await connect();
  state.at += 3_600_000;
  let release!: () => void;
  state.wait = new Promise<void>(resolve => { release = resolve; });
  const pending = worker()("google.list", { accountId });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state.refreshes, 1);
  state.wait = undefined;
  await run("google.list", { accountId });
  state.revoke = true;
  release();
  await assert.rejects(pending);
  assert.equal((await view()).status, "connected");
  assert.equal(notes.length, 0);
});

test("a rejected renewal notifies only the owner once and only the original Google account can resume", async () => {
  const { run, connect, state, view, notes, withdrawn } = await fixture();
  const accountId = await connect();
  await run("google.sync", { accountId, enabled: true, calendarId: "secondary" });
  state.revoke = true;
  state.at += 3_600_000;
  await assert.rejects(run("externalAccount.sync", { accountId }));
  await assert.rejects(run("externalAccount.sync", { accountId }));
  assert.equal((await view()).status, "reconnect_required");
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].recipients, [caller.actor.id]);
  assert.equal(notes[0].link, "/#/calendar?reconnect=" + accountId);
  state.primary = "different@example.test";
  await assert.rejects(connect(accountId), /original Google account/);
  assert.deepEqual(withdrawn, []);
  state.primary = "member@example.test";
  assert.equal(await connect(accountId), accountId);
  assert.equal((await view()).meetingCalendarId, "secondary");
  assert.equal((await view()).meetingSyncEnabled, true);
  assert.equal(await connect(accountId, false), accountId);
  assert.equal((await view()).meetingSyncEnabled, false);
  assert.equal((await view()).canWrite, false);
  assert.equal((await view()).status, "connected");
  assert.deepEqual(withdrawn, [notes[0].key]);
  await run("externalAccount.sync", { accountId });
});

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
