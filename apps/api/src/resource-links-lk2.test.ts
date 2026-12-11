import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResolvedCard } from "@open-workspace/core/resource-links";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { RESOURCE_LINKS, type ResourceLinks } from "@open-workspace/server-core/resource-links";
import { installed } from "./server.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * LK2 integration tests (CHAT-129): workspace resource link declarations and per-reader card resolvers for
 * Calendar (`calendar.event`), Meet (`meet.meeting`), Chat (`chat.message`, `chat.thread`), Sites (`sites.site`,
 * `sites.page`), Tasks (`todos.item`), and Forms (`forms.form`) on both SQLite and PostgreSQL.
 */

const SITES_ORIGIN = "http://sites.localhost:4998";

function actorContext(id: string, role: ExecutionContext["role"] = "member", workspace = "default"): ExecutionContext {
  return {
    workspace,
    actor: { id, name: id, kind: "person" },
    role,
    scopes: ["read", "write"],
    channel: "http",
    requestId: `req-${id}-${Date.now()}`,
  };
}

function assertStrictlyRestricted(card: ResolvedCard | undefined, expectedType: string, expectedId: string, label: string) {
  assert.ok(card, `${label}: expected a resolved card`);
  assert.equal(card.state, "restricted", `${label}: expected state="restricted", got ${JSON.stringify(card)}`);
  assert.equal(card.ref.type, expectedType, `${label}: ref.type`);
  assert.equal(card.ref.id, expectedId, `${label}: ref.id`);
  const raw = card as unknown as Record<string, unknown>;
  assert.equal(raw.name, undefined, `${label}: restricted card must not leak name`);
  assert.equal(raw.owner, undefined, `${label}: restricted card must not leak owner`);
  assert.equal(raw.cover, undefined, `${label}: restricted card must not leak cover`);
  assert.equal(raw.activity, undefined, `${label}: restricted card must not leak activity`);
  assert.equal(raw.reader, undefined, `${label}: restricted card must not leak reader`);
  assert.equal(raw.details, undefined, `${label}: restricted card must not leak details`);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: LK2 resolves Calendar, Meet, Chat, Sites, Tasks, and Forms resource links per reader and strips metadata when restricted (CHAT-129)`,
    { timeout: 180_000, skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async (t) => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      let resourceLinks: ResourceLinks | undefined;
      const captureModule: ServerModule = {
        manifest: {
          id: "lk2capture",
          version: "0.1.0",
          platform: PLATFORM_API,
          requires: [RESOURCE_LINKS],
        },
        start(_context, services) {
          resourceLinks = services.get(RESOURCE_LINKS);
          return {};
        },
      };

      const server = await accountsServer(
        t,
        {
          WORKSPACE_MODULES:
            "organization,authorization,admin,files,drive,office,rtc,calendar,meet,chat,sites,todos,forms,notifications,lk2capture",
          WORKSPACE_TESTING: "1",
          WORKSPACE_SITES_ORIGIN: SITES_ORIGIN,
          ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
        },
        [...installed, captureModule],
      ).finally(() => {
        if (pg) t.after(() => pg.stop());
      });

      assert.ok(resourceLinks, "RESOURCE_LINKS service must be bound by the server host");
      const links = resourceLinks!;

      // Verify all 6 LK2 modules registered declarations with the platform registry.
      const declaredModules = new Set(links.declarations().map((d) => d.module));
      for (const mod of ["calendar", "meet", "chat", "sites", "todos", "forms"]) {
        assert.ok(declaredModules.has(mod), `expected ${mod} declaration in RESOURCE_LINKS`);
      }

      const ada = await server.person("ada", "member");
      const bob = await server.person("bob", "member");
      const carol = await server.person("carol", "member");
      const dave = await server.person("dave", "member");
      const gus = await server.person("gus", "guest");
      await server.organization("other-org", "Other Org");
      await server.person("erin", "member", "other-org");

      const ok = async <T>(id: string, input: object, who: Headers): Promise<T> => {
        const res = await server.capability(id, input, who);
        assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
        return res.body as T;
      };

      const adaCtx = actorContext("ada");
      const bobCtx = actorContext("bob");
      const carolCtx = actorContext("carol");
      const daveCtx = actorContext("dave");
      const gusCtx = actorContext("gus", "guest");
      const erinCtx = actorContext("erin", "member", "other-org");

      // 1. Calendar event (`calendar.event`)
      const event = await ok<{ id: string }>(
        "calendar.event.create",
        {
          title: "Q4 Budget Review",
          location: "Room 402",
          attendees: ["bob"],
          time: { kind: "zoned", start: "2027-06-01T15:00", end: "2027-06-01T16:00", timeZone: "UTC" },
        },
        ada,
      );
      const parsedEvent = links.parse(`${PAGE}/#/calendar/event/${event.id}`, "default");
      assert.deepEqual(parsedEvent?.ref, { workspace: "default", type: "calendar.event", id: event.id });
      const parsedEventQuery = links.parse(`${PAGE}/#/calendar/day/2027-06-01?event=${event.id}`, "default");
      assert.deepEqual(parsedEventQuery?.ref, { workspace: "default", type: "calendar.event", id: event.id });

      const [adaEvent] = await links.resolve(adaCtx, [parsedEvent!]);
      assert.equal(adaEvent.state, "ok");
      assert.equal(adaEvent.kind, "event");
      assert.equal(adaEvent.name, "Q4 Budget Review");
      assert.equal(adaEvent.owner.id, "ada");
      assert.equal(adaEvent.owner.isCaller, true);
      assert.equal(adaEvent.reader.role, "manager");
      assert.equal(adaEvent.details?.location, "Room 402");
      assert.equal(adaEvent.details?.start, "2027-06-01T15:00:00");
      assert.equal(adaEvent.details?.end, "2027-06-01T16:00:00");

      const [bobEvent] = await links.resolve(bobCtx, [parsedEvent!]);
      assert.equal(bobEvent.state, "ok");
      assert.equal(bobEvent.kind, "event");
      assert.equal(bobEvent.name, "Q4 Budget Review");
      assert.equal(bobEvent.reader.role, "viewer");

      const [carolEvent] = await links.resolve(carolCtx, [parsedEvent!]);
      assertStrictlyRestricted(carolEvent, "calendar.event", event.id, "calendar unauthorized member");

      const [crossOrgEvent] = await links.resolve(erinCtx, [parsedEvent!]);
      assertStrictlyRestricted(crossOrgEvent, "calendar.event", event.id, "calendar cross-org");

      // 2. Meet meeting (`meet.meeting`)
      const { meeting } = await ok<{ meeting: { id: string; code: string; calendarEventId: string } }>(
        "meet.meeting.create",
        {
          title: "Executive Roadmap Sync", start: Date.UTC(2027, 5, 1, 12), end: Date.UTC(2027, 5, 1, 13),
          invitees: ["bob"],
          access: "restricted",
          guests: false,
        },
        ada,
      );
      const parsedMeetByCode = links.parse(`${PAGE}/#/meet/${meeting.code}`, "default");
      assert.deepEqual(parsedMeetByCode?.ref, { workspace: "default", type: "meet.meeting", id: meeting.code });
      const parsedMeetByJoin = links.parse(`${PAGE}/#/meet/join/${meeting.code}`, "default");
      assert.deepEqual(parsedMeetByJoin?.ref, { workspace: "default", type: "meet.meeting", id: meeting.code });
      const parsedMeetById = links.parse(`${PAGE}/#/meet/call/${meeting.id}`, "default");
      assert.deepEqual(parsedMeetById?.ref, { workspace: "default", type: "meet.meeting", id: meeting.id });

      const [adaMeet, bobMeet] = await Promise.all([
        links.resolve(adaCtx, [parsedMeetByCode!]).then((r) => r[0]),
        links.resolve(bobCtx, [parsedMeetById!]).then((r) => r[0]),
      ]);
      assert.equal(adaMeet.state, "ok");
      assert.equal(adaMeet.kind, "meeting");
      assert.equal(adaMeet.name, "Executive Roadmap Sync");
      assert.equal(adaMeet.reader.role, "manager");
      assert.equal(adaMeet.details?.code, meeting.code);

      assert.equal(bobMeet.state, "ok");
      assert.equal(bobMeet.kind, "meeting");
      assert.equal(bobMeet.name, "Executive Roadmap Sync");
      assert.equal(bobMeet.reader.role, "viewer");

      const [carolMeetByCode, carolMeetById] = await links.resolve(carolCtx, [parsedMeetByCode!, parsedMeetById!]);
      assertStrictlyRestricted(carolMeetByCode, "meet.meeting", meeting.code, "meet restricted non-invitee by code");
      assertStrictlyRestricted(carolMeetById, "meet.meeting", meeting.id, "meet restricted non-invitee by id");

      const [guestMeet] = await links.resolve(gusCtx, [parsedMeetByCode!]);
      assertStrictlyRestricted(guestMeet, "meet.meeting", meeting.code, "meet guest when guests disabled");

      const [crossOrgMeet] = await links.resolve(erinCtx, [parsedMeetByCode!]);
      assertStrictlyRestricted(crossOrgMeet, "meet.meeting", meeting.code, "meet cross-org");

      // 3. Chat message & thread (`chat.message`, `chat.thread`)
      const space = await ok<{ id: string }>(
        "chat.conversation.create",
        { kind: "space", name: "Secret Launch Room", people: ["bob"] },
        ada,
      );
      const rootMsg = await ok<{ id: string }>(
        "chat.message.send",
        { conversation: space.id, text: "Launch checklist for Friday" },
        ada,
      );
      const replyMsg = await ok<{ id: string }>(
        "chat.message.send",
        { conversation: space.id, thread: rootMsg.id, text: "Security sign-off complete" },
        bob,
      );
      // Add Dave with history: none so pre-join messages stay hidden from Dave.
      await ok("chat.member.add", { conversation: space.id, people: ["dave"], history: { mode: "none" } }, ada);

      const parsedMsg = links.parse(`${PAGE}/#/chat/c/${space.id}/m/${rootMsg.id}`, "default");
      assert.deepEqual(parsedMsg?.ref, { workspace: "default", type: "chat.message", id: rootMsg.id });
      assert.equal(parsedMsg?.target?.params?.conversation, space.id);

      const parsedReply = links.parse(`${PAGE}/#/chat/c/${space.id}/t/${rootMsg.id}/m/${replyMsg.id}`, "default");
      assert.deepEqual(parsedReply?.ref, { workspace: "default", type: "chat.message", id: replyMsg.id });
      assert.equal(parsedReply?.target?.thread, rootMsg.id);
      assert.equal(parsedReply?.target?.params?.conversation, space.id);

      const parsedThread = links.parse(`${PAGE}/#/chat/c/${space.id}/t/${rootMsg.id}`, "default");
      assert.deepEqual(parsedThread?.ref, { workspace: "default", type: "chat.thread", id: rootMsg.id });

      const [bobRootCard, bobReplyCard, bobThreadCard] = await links.resolve(bobCtx, [
        parsedMsg!,
        parsedReply!,
        parsedThread!,
      ]);
      assert.equal(bobRootCard.state, "ok");
      assert.equal(bobRootCard.kind, "message");
      assert.equal(bobRootCard.name, "Launch checklist for Friday");
      assert.equal(bobRootCard.details?.conversationId, space.id);

      assert.equal(bobReplyCard.state, "ok");
      assert.equal(bobReplyCard.kind, "message");
      assert.equal(bobReplyCard.name, "Security sign-off complete");
      assert.equal(bobReplyCard.details?.threadId, rootMsg.id);

      assert.equal(bobThreadCard.state, "ok");
      assert.equal(bobThreadCard.kind, "message");
      assert.equal(bobThreadCard.name, "Launch checklist for Friday");

      const [carolMsg, carolThread] = await links.resolve(carolCtx, [parsedMsg!, parsedThread!]);
      assertStrictlyRestricted(carolMsg, "chat.message", rootMsg.id, "chat non-member message");
      assertStrictlyRestricted(carolThread, "chat.thread", rootMsg.id, "chat non-member thread");

      const [daveOldMsg] = await links.resolve(daveCtx, [parsedMsg!]);
      assertStrictlyRestricted(daveOldMsg, "chat.message", rootMsg.id, "chat member outside history window");

      const [crossOrgMsg] = await links.resolve(erinCtx, [parsedMsg!]);
      assertStrictlyRestricted(crossOrgMsg, "chat.message", rootMsg.id, "chat cross-org message");

      // 4. Sites (`sites.site`, `sites.page`)
      const site = await ok<{ id: string }>(
        "sites.project.create",
        {
          name: "Engineering Portal",
          files: [
            { path: "index.html", content: "<h1>Engineering</h1>" },
            { path: "handbook.html", content: "<h1>Handbook</h1>" },
          ],
        },
        ada,
      );
      await ok("sites.access.grant", { site: site.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

      const parsedSite = links.parse(`${PAGE}/#/sites/view/${site.id}`, "default");
      assert.deepEqual(parsedSite?.ref, { workspace: "default", type: "sites.site", id: site.id });
      const parsedSitePage = links.parse(`${PAGE}/#/sites/view/${site.id}/handbook.html`, "default");
      assert.deepEqual(parsedSitePage?.ref, { workspace: "default", type: "sites.page", id: site.id });
      assert.equal(parsedSitePage?.target?.params?.page, "handbook.html");
      const parsedSitePreview = links.parse(`${PAGE}/#/sites/preview/${site.id}/1`, "default");
      assert.deepEqual(parsedSitePreview?.ref, { workspace: "default", type: "sites.site", id: site.id });

      const [adaSite] = await links.resolve(adaCtx, [parsedSite!]);
      assert.equal(adaSite.state, "ok");
      assert.equal(adaSite.kind, "site");
      assert.equal(adaSite.name, "Engineering Portal");
      assert.equal(adaSite.reader.role, "manager");

      const [bobSitePage, bobSitePreview] = await links.resolve(bobCtx, [parsedSitePage!, parsedSitePreview!]);
      assert.equal(bobSitePage.state, "ok");
      assert.equal(bobSitePage.kind, "site");
      assert.equal(bobSitePage.name, "Engineering Portal");
      assert.equal(bobSitePage.reader.role, "viewer");
      assert.equal(bobSitePage.details?.page, "handbook.html");
      // Viewer of published site without edit/publish rights cannot resolve draft preview cards.
      assertStrictlyRestricted(bobSitePreview, "sites.site", site.id, "sites viewer on preview link");

      const [carolSite] = await links.resolve(carolCtx, [parsedSite!]);
      assertStrictlyRestricted(carolSite, "sites.site", site.id, "sites unauthorized reader");

      const [crossOrgSite] = await links.resolve(erinCtx, [parsedSite!]);
      assertStrictlyRestricted(crossOrgSite, "sites.site", site.id, "sites cross-org");

      // 5. Tasks (`todos.item`)
      const task = await ok<{ id: string }>(
        "todos.item.create",
        { title: "Prepare Q4 board deck", related: ["bob"], due: "2027-06-15" },
        ada,
      );
      const parsedTaskItem = links.parse(`${PAGE}/#/calendar/tasks/item/${task.id}`, "default");
      assert.deepEqual(parsedTaskItem?.ref, { workspace: "default", type: "todos.item", id: task.id });
      const parsedTaskShort = links.parse(`${PAGE}/#/todos/${task.id}`, "default");
      assert.deepEqual(parsedTaskShort?.ref, { workspace: "default", type: "todos.item", id: task.id });
      const parsedTaskQuery = links.parse(`${PAGE}/#/calendar/tasks?task=${task.id}`, "default");
      assert.deepEqual(parsedTaskQuery?.ref, { workspace: "default", type: "todos.item", id: task.id });

      const [adaTask, bobTask] = await Promise.all([
        links.resolve(adaCtx, [parsedTaskItem!]).then((r) => r[0]),
        links.resolve(bobCtx, [parsedTaskShort!]).then((r) => r[0]),
      ]);
      assert.equal(adaTask.state, "ok");
      assert.equal(adaTask.kind, "task");
      assert.equal(adaTask.name, "Prepare Q4 board deck");
      assert.equal(adaTask.reader.role, "manager");

      assert.equal(bobTask.state, "ok");
      assert.equal(bobTask.kind, "task");
      assert.equal(bobTask.name, "Prepare Q4 board deck");
      assert.equal(bobTask.reader.role, "viewer");

      const [carolTask] = await links.resolve(carolCtx, [parsedTaskItem!]);
      assertStrictlyRestricted(carolTask, "todos.item", task.id, "todos unauthorized reader");

      const [crossOrgTask] = await links.resolve(erinCtx, [parsedTaskItem!]);
      assertStrictlyRestricted(crossOrgTask, "todos.item", task.id, "todos cross-org");

      // 6. Forms (`forms.form`)
      const form = await ok<{ id: string }>(
        "forms.form.create",
        {
          title: "Vendor Security Intake",
          description: "Confidential vendor onboarding",
          sections: [{ id: "sec-1", title: "Basics", order: 0, nextAction: { kind: "submit" } }],
          questions: [{ id: "q-1", sectionId: "sec-1", order: 0, type: "short_answer", title: "Vendor name", required: true }],
        },
        ada,
      );
      const parsedForm = links.parse(`${PAGE}/#/forms/${form.id}`, "default");
      assert.deepEqual(parsedForm?.ref, { workspace: "default", type: "forms.form", id: form.id });
      const parsedFormRespond = links.parse(`${PAGE}/#/forms/${form.id}/respond`, "default");
      assert.deepEqual(parsedFormRespond?.ref, { workspace: "default", type: "forms.form", id: form.id });
      const parsedFormEdit = links.parse(`${PAGE}/#/forms/${form.id}/edit`, "default");
      assert.deepEqual(parsedFormEdit?.ref, { workspace: "default", type: "forms.form", id: form.id });

      // While still a draft, only smart-table readers/editors see it; bob and carol both get restricted.
      const [adaDraftForm] = await links.resolve(adaCtx, [parsedForm!]);
      assert.equal(adaDraftForm.state, "ok");
      assert.equal(adaDraftForm.kind, "form");
      assert.equal(adaDraftForm.name, "Vendor Security Intake");
      assert.equal(adaDraftForm.reader.role, "manager");

      const [bobDraftForm] = await links.resolve(bobCtx, [parsedForm!]);
      assertStrictlyRestricted(bobDraftForm, "forms.form", form.id, "forms draft non-reader");

      // Publish to specific user audience ["bob"]: bob resolves as respondent, carol stays restricted.
      await ok(
        "forms.form.publish",
        { id: form.id, audience: { kind: "users", userIds: ["bob"] } },
        ada,
      );

      const [bobPublishedForm] = await links.resolve(bobCtx, [parsedFormRespond!]);
      assert.equal(bobPublishedForm.state, "ok");
      assert.equal(bobPublishedForm.kind, "form");
      assert.equal(bobPublishedForm.name, "Vendor Security Intake");
      assert.equal(bobPublishedForm.reader.role, "commenter");

      const [carolPublishedForm] = await links.resolve(carolCtx, [parsedFormRespond!]);
      assertStrictlyRestricted(carolPublishedForm, "forms.form", form.id, "forms outside audience");

      const [crossOrgForm] = await links.resolve(erinCtx, [parsedForm!]);
      assertStrictlyRestricted(crossOrgForm, "forms.form", form.id, "forms cross-org");

      // Batch resolve all 6 types in one call for authorized owner vs unauthorized reader.
      const batchRefs = [parsedEvent!, parsedMeetByCode!, parsedMsg!, parsedSite!, parsedTaskItem!, parsedForm!];
      const adaBatch = await links.resolve(adaCtx, batchRefs);
      assert.deepEqual(
        adaBatch.map((card) => (card.state === "ok" ? card.kind : card.state)),
        ["event", "meeting", "message", "site", "task", "form"],
      );
      const carolBatch = await links.resolve(carolCtx, batchRefs);
      for (let i = 0; i < batchRefs.length; i++) {
        assertStrictlyRestricted(carolBatch[i], batchRefs[i]!.ref.type, batchRefs[i]!.ref.id, `batch[${i}]`);
      }
      await ok("calendar.event.delete", { event: meeting.calendarEventId }, ada);
      const removed = await links.resolve(bobCtx, [parsedMeetByCode!, parsedMeetById!]);
      assertStrictlyRestricted(removed[0], "meet.meeting", meeting.code, "cancelled meeting code");
      assertStrictlyRestricted(removed[1], "meet.meeting", meeting.id, "cancelled meeting id");
    },
  );
}
