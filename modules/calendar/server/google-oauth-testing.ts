import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { CalendarRepository } from "./repository.ts";
import type { CalendarCoexistenceRepository } from "./coexistence-repository.ts";
import type { ConfigRepository } from "@open-workspace/server-core/config/repository";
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

export const caller: ExecutionContext = { workspace: "default", actor: { kind: "person", id: "member", name: "Member" },
  channel: "http", scopes: ["read", "write", "admin"], requestId: "google" };

type Stores = { calendar: CalendarRepository; calendarCoexistence: CalendarCoexistenceRepository; config: ConfigRepository };

export async function fixture(stores?: Stores) {
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("calendar", Object.values(coexistenceEvents));
  const secrets = sealedSecrets(stores?.config ?? memoryConfig(), sealer(randomBytes(32)));
  const calendarRepository = stores?.calendar ?? memoryCalendar(), repository = stores?.calendarCoexistence ?? memoryCalendarCoexistence();
  const access = calendarAccess(calendarRepository, undefined, async () => undefined, async () => true);
  const notes: NotificationRequest[] = [], withdrawn: string[] = [];
  const state = { at: Date.UTC(2026, 11, 1), primary: "member@example.test", refreshes: 0, unauthorized: 0,
    scope: "", challenge: "", revoke: false, outage: false, offline: true, rotate: false, calendarList: undefined as Promise<void> | undefined, wait: undefined as Promise<void> | undefined };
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
          assert.equal(form.get("refresh_token"), state.rotate && state.refreshes ? "rotated" : "offline");
          const generation = ++state.refreshes;
          await state.wait;
          if (state.outage) return Response.json({}, { status: 503 });
          if (state.revoke) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return Response.json({ access_token: "fresh-" + generation, refresh_token: state.rotate ? "rotated" : undefined, expires_in: 3600 });
        }
        if (String(url).includes("/calendarList/primary")) return Response.json({ id: state.primary });
        if (state.unauthorized > 0) {
          state.unauthorized--;
          return Response.json({}, { status: 401 });
        }
        if (String(url).includes("/freeBusy")) return Response.json({ calendars: { primary: { busy: [] } } });
        if (String(url).includes("/calendarList?")) {
          await state.calendarList;
          return Response.json({ items: [{ id: "secondary", summary: "Review" }] });
        }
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
  return { run, start, connect, state, notes, withdrawn, view, worker, provider, calendarRepository };
}

export async function verifyGoogleRecovery(stores?: Stores) {
  const { run, connect, state, view, notes, withdrawn } = await fixture(stores);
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
}
