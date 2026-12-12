import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { instantSchema, timeZoneSchema } from "@open-workspace/core/localization";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { testEndpoints } from "./push/endpoints.ts";
import { testOutbox, testServer } from "./test-mail.ts";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. It does what the
 * modules that tell people do, so that the notifications module's acceptance does not wait for them: it publishes a
 * mention event of its own, as every module with mentions does (PEO-006), and it uses the port, with a text of its own
 * catalog that carries a time, as the calendar would for a meeting, and with a call that rings and stops. It also
 * points the push providers at the tests' stand-in, and catches the notification mail a server for the tests sends.
 * For the workspace's own mail (K3) it offers a stand-in of an organization's own mail server, as the mail module
 * would offer its native mail server, and keeps what is submitted through it.
 */

const MODULE = "notificationsfixture";
const definition = (id: string, act: "read" | "edit", description: string, input: CapabilityDefinition["input"], output: CapabilityDefinition["output"]): CapabilityDefinition => ({
  id, version: 1, module: MODULE, kind: "command", effect: "write", idempotent: false, execution: "inline",
  acts: [{ act, resource: "test.fixture" }],
  channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: ["write"] }, description, input, output,
});
const told = { type: "object", required: ["told"], properties: { told: { type: "array", items: { type: "string" } } } };

export const notificationsFixture: ServerModule = {
  manifest: {
    id: MODULE, version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [NOTIFICATIONS, EVENTS], optional: [OUTBOUND_MAIL],
    events: [{
      type: `${MODULE}.mention.created`, version: 1, resource: "drive.file",
      description: "Someone was mentioned in a comment the test fixture pretends was written. Declared by the notifications module's test fixture.",
      data: {
        type: "object", required: ["mention", "author", "readable"],
        properties: {
          mention: { type: "object", description: "Who is named, by id, and the resource and anchor where." },
          author: { type: "object", description: "Who wrote it." }, readable: { type: "boolean" },
        },
      },
    }, {
      type: `${MODULE}.mention.removed`, version: 1, resource: "drive.file",
      description: "A mention the test fixture pretends was written is no longer in its comment. Declared by the notifications module's test fixture.",
      data: { type: "object", required: ["mention"], properties: { mention: { type: "object", description: "Who was named, by id, and the resource and anchor where." } } },
    }],
  },
  start(_context, services) {
    const notifications = services.get(NOTIFICATIONS);
    const events = services.get(EVENTS);
    services.find(OUTBOUND_MAIL)?.register?.({
      server: {
        module: MODULE,
        async state() { return testServer.ready ? { ready: true, host: "mail.example.test" } : { ready: false, reason: "The test fixture's mail server is off." }; },
        async submit(_workspace, message) {
          if (!testServer.ready) throw new Error("The test fixture's mail server is off.");
          testServer.sent.push(structuredClone(message));
        },
        async records(_workspace, domain) {
          return [
            { purpose: "spf", type: "TXT", name: domain, value: "v=spf1 a:mail.example.test ~all" },
            { purpose: "dkim", type: "TXT", name: `ow._domainkey.${domain}`, value: "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=" },
          ];
        },
      },
    });
    notifications.catalog(MODULE, {
      "en-US": { "notificationsfixture.meeting.title": "{organizer} invited you to {title}", "notificationsfixture.meeting.body": "Starts {start}", "notificationsfixture.call.title": "{caller} is calling" },
      "zh-CN": { "notificationsfixture.meeting.title": "{organizer}邀请你参加{title}", "notificationsfixture.meeting.body": "开始时间：{start}", "notificationsfixture.call.title": "{caller}来电" },
    });
    return {
      capabilities: [{
        definition: definition(`${MODULE}.mention.create`, "edit", "Publishes a mention of a person in a comment of a file, as a module with mentions does, so that the notifications module tells them. A fixture of the tests.",
          { type: "object", required: ["user", "file", "comment"], additionalProperties: false, properties: { user: { type: "string" }, file: { type: "string" }, comment: { type: "string" }, readable: { type: "boolean" } } },
          { type: "object", required: ["event"], properties: { event: { type: "string" } } }),
        async run(input, context) {
          const { user, file, comment, readable = true } = input as { user: string; file: string; comment: string; readable?: boolean };
          const event = await events.publish(context, `${MODULE}.mention.created`, {
            mention: { kind: "person", id: user, resource: { workspace: context.workspace, type: "drive.file", id: file }, anchor: { kind: "comment", id: comment } },
            author: { id: context.actor.id, kind: "person" }, readable,
          }, { subject: file });
          return { event: event.id };
        },
      }, {
        definition: definition(`${MODULE}.mention.remove`, "edit", "Publishes that a mention of a person is no longer in a comment of a file, as a module with mentions does when it is edited out, so that the notifications module drops what it still holds. A fixture of the tests.",
          { type: "object", required: ["user", "file", "comment"], additionalProperties: false, properties: { user: { type: "string" }, file: { type: "string" }, comment: { type: "string" } } },
          { type: "object", required: ["event"], properties: { event: { type: "string" } } }),
        async run(input, context) {
          const { user, file, comment } = input as { user: string; file: string; comment: string };
          const event = await events.publish(context, `${MODULE}.mention.removed`, {
            mention: { kind: "person", id: user, resource: { workspace: context.workspace, type: "drive.file", id: file }, anchor: { kind: "comment", id: comment } },
          }, { subject: file });
          return { event: event.id };
        },
      }, {
        definition: definition(`${MODULE}.meeting.invite`, "edit", "Tells people of a meeting through the notifications port, with its start as an instant and the zone it was planned in. A fixture of the tests.",
          { type: "object", required: ["users", "title", "start", "key"], additionalProperties: false, properties: { users: { type: "array", items: { type: "string" } }, title: { type: "string" }, start: instantSchema, timeZone: timeZoneSchema, key: { type: "string" } } }, told),
        run(input, context) {
          const { users, title, start, timeZone, key } = input as { users: string[]; title: string; start: string; timeZone?: string; key: string };
          return notifications.notify(context, {
            recipients: users, app: MODULE, category: "invitation", key, actor: context.actor.id, link: "/#/calendar",
            title: { id: "notificationsfixture.meeting.title", params: { organizer: { person: context.actor.id }, title } },
            body: { id: "notificationsfixture.meeting.body", params: { start: { instant: start, ...(timeZone ? { timeZone } : {}) } } },
          });
        },
      }, {
        definition: definition(`${MODULE}.call.ring`, "edit", "Rings people for a call through the notifications port, or stops the ringing with stop: true. A fixture of the tests.",
          { type: "object", required: ["users", "call"], additionalProperties: false, properties: { users: { type: "array", items: { type: "string" } }, call: { type: "string" }, stop: { type: "boolean" }, seconds: { type: "integer" } } }, told),
        run(input, context) {
          const { users, call, stop, seconds = 30 } = input as { users: string[]; call: string; stop?: boolean; seconds?: number };
          return notifications.notify(context, {
            recipients: users, app: MODULE, category: "call", key: `call:${call}`, actor: context.actor.id, urgency: "high", link: `/#/meet/call/${call}`,
            title: { id: "notificationsfixture.call.title", params: { caller: { person: context.actor.id } } },
            call: stop ? { id: call, state: "stopped" } : { id: call, state: "ringing", expiresAt: Date.now() + seconds * 1000, video: true },
          });
        },
      }, {
        definition: definition(`${MODULE}.mail.catch`, "edit", "Keeps the notification mail this server sends, instead of sending none, and forgets what was kept before; with on: false, stops. A fixture of the tests.",
          { type: "object", additionalProperties: false, properties: { on: { type: "boolean" } } }, { type: "object", required: ["on"], properties: { on: { type: "boolean" } } }),
        run(input) {
          testOutbox.on = (input as { on?: boolean }).on !== false;
          testOutbox.sent.length = 0;
          return { on: testOutbox.on };
        },
      }, {
        definition: definition(`${MODULE}.mail.list`, "read", "The notification mail kept since mail.catch, in the order it was sent, with each message's recipient, subject, text, language and iCalendar part. A fixture of the tests.",
          { type: "object", additionalProperties: false, properties: {} },
          { type: "object", required: ["sent"], properties: { sent: { type: "array", items: { type: "object" } } } }),
        run() { return { sent: [...testOutbox.sent] }; },
      }, {
        definition: definition(`${MODULE}.server.offer`, "edit", "Turns the stand-in of an organization's own mail server on or off for the workspace's own mail, and forgets what it kept. A fixture of the tests.",
          { type: "object", additionalProperties: false, properties: { ready: { type: "boolean" } } }, { type: "object", required: ["ready"], properties: { ready: { type: "boolean" } } }),
        run(input) {
          testServer.ready = (input as { ready?: boolean }).ready !== false;
          testServer.sent.length = 0;
          return { ready: testServer.ready };
        },
      }, {
        definition: definition(`${MODULE}.server.list`, "read", "The messages submitted through the stand-in of an organization's own mail server since server.offer, in order, each with its sender. A fixture of the tests.",
          { type: "object", additionalProperties: false, properties: {} },
          { type: "object", required: ["sent"], properties: { sent: { type: "array", items: { type: "object" } } } }),
        run() { return { sent: [...testServer.sent] }; },
      }, {
        definition: definition(`${MODULE}.push.point`, "edit", "Points the push providers at the tests' stand-in: the addresses given replace the settings' until the server stops. A fixture of the tests.",
          { type: "object", required: ["endpoints"], additionalProperties: false, properties: { endpoints: { type: "object", description: "Addresses by setting key, such as notifications.apns.endpoint." } } },
          { type: "object", required: ["pointed"], properties: { pointed: { type: "integer" } } }),
        run(input) {
          const { endpoints } = input as { endpoints: Record<string, string> };
          for (const key of Object.keys(testEndpoints)) delete testEndpoints[key];
          Object.assign(testEndpoints, endpoints);
          return { pointed: Object.keys(endpoints).length };
        },
      }],
    };
  },
};
