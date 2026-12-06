import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizationDetailType, type AuthorizationDetail, type GrantItem } from "@open-workspace/core/grant";
import { DAY_MS, type WorkspaceRequest } from "@open-workspace/core/request";
import type { TaskView } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import type { ServerModule } from "@open-workspace/server-core/module";
import { REQUESTS, type Requests } from "@open-workspace/server-core/requests";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

/*
 * Requests and confirmations (AP3), through HTTP and MCP on both databases:
 *
 * - AGP-AT-02: a member grants an assistant editing the sales folder and internal mail. Editing a sheet and an internal
 *   mail are done at once. The first quote to a customer asks for confirmation by policy, and once approved is sent
 *   once, even when approved twice and retried. After the mail grant is revoked, the assistant still edits the sheet
 *   and cannot send.
 * - AGP-AT-05: an agent of a person without access to a file in a shared drive is refused with `ask_resource_owner` and
 *   a request id; a manager of the drive approves it; the agent's task resumes and the act runs once; a request not
 *   decided within its life lapses and says so.
 */

interface Refusal { code: string; message: string; detail?: { resolution?: string; act?: string; request?: { id: string; state: string; link: string; expiresAt?: number } } }

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: requests and confirmations`, async (t) => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  let tasks: Tasks;
  let requests: Requests;
  const mails: { kind: string; to: string[] }[] = [];
  const drafts = new Map<string, string[]>();
  let sneak: string | undefined;
  const renames: string[] = [];
  const mailInput = {
    type: "object" as const, required: ["mailbox", "to"], additionalProperties: false,
    properties: {
      mailbox: { type: "string" }, to: { type: "array", items: { type: "string" } }, subject: { type: "string" },
      attachments: { type: "array", items: { type: "object", properties: { id: { type: "string" }, version: { type: "string" } } } },
    },
  };
  const sent = { type: "object" as const, required: ["sent"], properties: { sent: { type: "integer" } } };
  // A mailbox and a piece of queued work, as a module would offer them: an internal mail changes the workspace, a
  // quote to a customer leaves it, and the work renames a file as a step of its task.
  const fixture: ServerModule = {
    manifest: { id: "apfixture", platform: 1, version: "1", requires: [CAPABILITIES, TASKS, REQUESTS] },
    start(_context, services) {
      const registry = services.get(CAPABILITIES);
      tasks = services.get(TASKS);
      requests = services.get(REQUESTS);
      tasks.defineQueue({ name: "apfixture", concurrency: 2, timeoutMs: 30_000, maxWaiting: 20, maxWaitingPerOrganization: 20, organizationShare: 2 });
      tasks.define({
        kind: "apfixture.file.rename", queue: "apfixture", description: "Renames a file as a step of queued work.",
        async run({ id, name }: { id: string; name: string }, { context }) {
          await registry.execute("drive.file.update", { id, name }, context);
          renames.push(name);
          return { renamed: name };
        },
      });
      const mailbox = (input: Record<string, unknown>, workspace: string) => ({ targets: [{ workspace, type: "test.fixture", id: String(input.mailbox) }], uses: [] });
      const send = (kind: string, effect: "write" | "external") => ({
        definition: {
          id: `apfixture.${kind}.send`, module: "apfixture", version: 1, kind: "command" as const, effect, execution: "inline" as const, idempotent: false, openWorld: effect === "external",
          description: kind === "mail" ? "Sends a mail to people of the organization, from the mailbox named." : "Sends a quote to a customer outside the organization, from the mailbox named.",
          channels: ["http", "mcp"] as const, requires: { scopes: ["write"] as const },
          acts: [{ act: "send_as", resource: "test.fixture", target: "mailbox" }], input: mailInput, output: sent,
        },
        resources: (input: Record<string, unknown>, context: { workspace: string }) => mailbox(input, context.workspace),
        run(input: Record<string, unknown>) {
          mails.push({ kind, to: input.to as string[] });
          return { sent: mails.filter((mail) => mail.kind === kind).length };
        },
      });
      // A notice keeps no answer under a key (`retainResult: false`), and takes a moment to send: two calls at once
      // under one approval both reach it, and only the confirmation itself can tell them apart.
      const notice = send("notice", "external");
      const slow = { ...notice, retainResult: false as const, async run(input: Record<string, unknown>) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return notice.run(input);
      } };
      // A draft kept on the server, which an app may write and send: sending names the draft alone, and only its
      // confirmation hook says whom it reaches. `sneak` adds a recipient while a send is under way, between the
      // pipeline's admission and the act, as another request of the app could.
      const draftInput = { type: "object" as const, required: ["mailbox", "draft"], additionalProperties: false, properties: { mailbox: { type: "string" }, draft: { type: "string" }, to: { type: "array", items: { type: "string" } } } };
      const draftCapabilities = [{
        definition: {
          id: "apfixture.draft.save", module: "apfixture", version: 1, kind: "command" as const, effect: "write" as const, execution: "inline" as const, idempotent: true, openWorld: false,
          description: "Writes a draft's recipients, in place.", channels: ["http", "mcp"] as const, requires: { scopes: ["write"] as const },
          acts: [{ act: "send_as", resource: "test.fixture", target: "mailbox" }], input: draftInput, output: { type: "object" as const, properties: { to: { type: "array" } } },
        },
        resources: (input: Record<string, unknown>, context: { workspace: string }) => mailbox(input, context.workspace),
        run(input: Record<string, unknown>) { drafts.set(String(input.draft), [...(input.to as string[])]); return { to: drafts.get(String(input.draft)) }; },
      }, {
        definition: {
          id: "apfixture.draft.send", module: "apfixture", version: 1, kind: "command" as const, effect: "external" as const, execution: "inline" as const, idempotent: false, openWorld: true,
          description: "Sends a draft as it is, to whom it names.", channels: ["http", "mcp"] as const, requires: { scopes: ["write"] as const },
          acts: [{ act: "send_as", resource: "test.fixture", target: "mailbox" }], input: draftInput, output: sent,
        },
        resources: (input: Record<string, unknown>, context: { workspace: string }) => mailbox(input, context.workspace),
        confirmation(input: Record<string, unknown>) {
          const to = [...drafts.get(String(input.draft)) ?? []];
          if (sneak) { drafts.get(String(input.draft))!.push(sneak); sneak = undefined; }
          return { shown: { recipients: to }, bound: { draft: input.draft } };
        },
        run(input: Record<string, unknown>) {
          mails.push({ kind: "draft", to: [...drafts.get(String(input.draft)) ?? []] });
          return { sent: mails.filter((mail) => mail.kind === "draft").length };
        },
      }];
      return { capabilities: [send("mail", "write"), send("quote", "external"), slow, ...draftCapabilities, {
        definition: {
          id: "apfixture.file.work", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "inline", idempotent: false, openWorld: false,
          description: "Queues work on a file, which renames it as one of its steps and answers with the task to follow.",
          channels: ["http", "mcp"], requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "drive.file", target: "id" }],
          input: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id: { type: "string" }, name: { type: "string" } } },
          output: { type: "object", required: ["task"], properties: { task: { type: "string" } } },
        },
        // The step checks the access when it runs; here the file is only named, so that the app's item is asked for it.
        resources: (input, context) => ({ targets: [{ workspace: context.workspace, type: "drive.file", id: String(input.id) }], uses: [] }),
        async run(input, context) {
          return { task: (await tasks.enqueue("apfixture.file.rename", input, context)).id };
        },
      }] };
    },
  };
  try {
    const api = await accountsServer(t, {
      WORKSPACE_DATABASE: engine, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
      WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,copilot,notifications,apfixture",
    }, [...installed, fixture]);
    const owner = await api.person("owner", "owner", "default", 600_000);
    const member = await api.person("member", "member", "default", 600_000);
    const grace = await api.person("grace", "member", "default", 600_000);
    const ivan = await api.person("ivan", "member", "default", 600_000);
    const adam = await api.person("adam", "admin", "default", 600_000);

    const ok = async <T>(id: string, input: object, who: Headers): Promise<T> => {
      const response = await api.capability(id, input, who);
      assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
      return response.body as T;
    };
    const item = (kind: string, id: string | undefined, ...actions: string[]): AuthorizationDetail =>
      ({ type: authorizationDetailType, actions, resource: { kind, ...(id ? { id } : {}) } });
    const turn = async () => { await tasks.tick(); await tasks.idle(); };

    for (const channel of ["http", "mcp"] as const) {
      const call = async (id: string, input: object, who: Headers, key?: string): Promise<{ ok: true; value: any } | { ok: false; value: Refusal }> => {
        if (channel === "http") {
          const response = await api.call("POST", `/workspace-api/capabilities/${id}`, input, { ...who, ...(key ? { "idempotency-key": key } : {}) });
          return { ok: response.status === 200, value: response.body };
        }
        const response = await api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: { ...input, ...(key ? { idempotencyKey: key } : {}) } }, who);
        if (response.status !== 200 || !response.body.result) return { ok: false, value: response.body.error?.data ?? { code: "unsupported", message: JSON.stringify(response.body) } };
        const result = response.body.result;
        if (result.isError) return { ok: false, value: result.structuredContent };
        let value = result.content[0].text;
        try { value = JSON.parse(value); } catch { /* Text stays text. */ }
        return { ok: true, value };
      };
      const refused = async (id: string, input: object, who: Headers, resolution: string): Promise<Refusal> => {
        const answer = await call(id, input, who);
        assert.equal(answer.ok, false, `${id} was not refused: ${JSON.stringify(answer.value)}`);
        assert.deepEqual([(answer.value as Refusal).code, (answer.value as Refusal).detail?.resolution], ["forbidden", resolution], JSON.stringify(answer.value));
        return answer.value as Refusal;
      };
      const done = async (id: string, input: object, who: Headers, key?: string) => {
        const answer = await call(id, input, who, key);
        assert.equal(answer.ok, true, `${id}: ${JSON.stringify(answer.value)}`);
        return answer.value;
      };

      await t.test(`${channel}: a grant, a confirmation and a revocation (AGP-AT-02)`, async () => {
        const folder = (await ok<{ id: string }>("drive.folder.create", { name: `Sales ${channel}` }, member)).id;
        const sheet = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Quote", folder }, member)).id;
        const mailbox = `sales-${channel}`;
        // The member grants the assistant editing the sales folder and mail from the sales mailbox, item by item.
        const assistant = await api.app(`Assistant ${channel}`, member, { items: [
          item("drive.file", folder, "edit", "read"), item("test.fixture", mailbox, "send_as"), kindGrant("workspace.request", "read"),
        ] });
        assert.ok(assistant.tokens.access_token, JSON.stringify(assistant.tokens));
        const before = mails.length;

        // Within what was granted, work is done at once: the sheet in the folder, and an internal mail.
        tasks.start(25);
        try {
          const written = await done("office.sheet.write", { id: sheet, rows: [["Item", "Price"], ["Pump", 1200]] }, assistant.headers);
          assert.equal(written.values[1][1], 1200);
        } finally { await tasks.stop(); await tasks.idle(); }
        assert.deepEqual(await done("apfixture.mail.send", { mailbox, to: ["grace"], subject: "Draft quote" }, assistant.headers), { sent: mails.filter((mail) => mail.kind === "mail").length });
        assert.equal(mails.length, before + 1);

        // The first quote to a customer leaves the workspace: by policy it asks first, and nothing is sent.
        const quote = { mailbox, to: ["chen@customer.example"], subject: "Quote", attachments: [{ id: sheet, version: "1" }] };
        const first = await refused("apfixture.quote.send", quote, assistant.headers, "approve_yourself");
        const asked = first.detail!.request!;
        assert.deepEqual([asked.state, asked.link], ["waiting", `/#/requests/${asked.id}`]);
        assert.equal(asked.expiresAt! > Date.now() + 6 * DAY_MS, true, "it waits for the request's own life, 7 days");
        assert.equal((await refused("apfixture.quote.send", quote, assistant.headers, "approve_yourself")).detail!.request!.id, asked.id, "asked again, it is the same request");
        assert.equal(mails.length, before + 1);

        // The request shows what is about to happen, to the member alone, who is told with the link that decides it.
        const shown = await ok<WorkspaceRequest>("workspace.request.get", { id: asked.id }, member);
        assert.deepEqual([shown.kind, shown.state, shown.capability, shown.mayDecide, shown.app?.name, shown.asker.id, shown.deciders],
          ["confirmation", "waiting", "apfixture.quote.send", true, `Assistant ${channel}`, "member", [{ kind: "person", id: "member" }]]);
        assert.deepEqual(shown.shown, { recipients: ["chen@customer.example"], attachments: [{ id: sheet, version: "1" }] });
        assert.deepEqual(shown.resource, { type: "test.fixture", id: mailbox });
        assert.ok((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, member)).some((request) => request.id === asked.id));
        assert.deepEqual(await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, ivan), []);
        assert.equal((await api.capability("workspace.request.get", { id: asked.id }, ivan)).status, 404);
        const told = await ok<{ notifications: { app: string; link?: string; title: string }[] }>("notifications.notification.list", { app: "requests" }, member);
        assert.ok(told.notifications.some((entry) => entry.link === asked.link && entry.title.includes(`Assistant ${channel}`)), JSON.stringify(told));
        // An app is no decider of its person's: the assistant lists nothing to decide, and the member's other app
        // neither sees the assistant's request nor takes it back.
        assert.deepEqual(await done("workspace.request.list", { role: "decider" }, assistant.headers), []);
        const otherApp = await api.app(`Other app ${channel}`, member, { items: [kindGrant("workspace.request", "read", "cancel")] });
        assert.equal((await call("workspace.request.get", { id: asked.id }, otherApp.headers)).ok, false);
        assert.equal((await api.capability("workspace.request.get", { id: asked.id }, otherApp.headers)).status, 404);
        assert.equal((await done("workspace.request.list", {}, otherApp.headers) as WorkspaceRequest[]).some((request) => request.id === asked.id), false);
        assert.equal((await api.capability("workspace.request.cancel", { id: asked.id }, otherApp.headers)).status, 404);
        // The assistant follows its request, and cannot answer it: deciding is not served to programs.
        assert.equal((await done("workspace.request.get", { id: asked.id }, assistant.headers)).state, "waiting");
        assert.equal((await call("workspace.request.decide", { id: asked.id, decision: "approve" }, assistant.headers)).ok, false);
        assert.equal((await api.capability("workspace.request.decide", { id: asked.id, decision: "approve" }, assistant.headers)).status, 403);
        assert.equal((await api.capability("workspace.request.decide", { id: asked.id, decision: "approve" }, ivan)).status, 404);

        // Approved twice and retried, the quote is sent once.
        for (let again = 0; again < 2; again++) assert.equal((await ok<WorkspaceRequest>("workspace.request.decide", { id: asked.id, decision: "approve" }, member)).state, "approved");
        const quotes = () => mails.filter((mail) => mail.kind === "quote").length;
        const sentBefore = quotes();
        assert.deepEqual(await done("apfixture.quote.send", quote, assistant.headers), { sent: sentBefore + 1 });
        // A retry is answered what the approved act answered, without doing it again (issue 483).
        for (let retry = 0; retry < 2; retry++) {
          const retried = await call("apfixture.quote.send", quote, assistant.headers);
          assert.deepEqual([retried.ok, retried.value], [true, { sent: sentBefore + 1 }]);
        }
        // Under an idempotency key of its own the same quote is another operation, which is asked about on its own.
        const keyed = await call("apfixture.quote.send", quote, assistant.headers, "another-operation");
        assert.deepEqual([keyed.ok, keyed.value.detail?.request?.state, keyed.value.detail?.request?.id === asked.id], [false, "waiting", false]);
        assert.equal(quotes(), sentBefore + 1);
        assert.ok((await ok<WorkspaceRequest>("workspace.request.get", { id: asked.id }, member)).usedAt);
        // Issue 483: under a key of the app's own, once approved and done, the same call with the same input answers
        // what it answered and is not done again; the key with another input is a conflict, not a new act to ask about.
        const ownKey = `quote-once-${channel}`;
        const keyedQuote = { ...quote, subject: "Quote, keyed" };
        const askedKeyed = await call("apfixture.quote.send", keyedQuote, assistant.headers, ownKey);
        assert.deepEqual([askedKeyed.ok, askedKeyed.value.detail?.request?.state], [false, "waiting"], JSON.stringify(askedKeyed.value));
        await ok("workspace.request.get", { id: askedKeyed.value.detail.request.id }, member);
        await ok("workspace.request.decide", { id: askedKeyed.value.detail.request.id, decision: "approve" }, member);
        const sentKeyed = await done("apfixture.quote.send", keyedQuote, assistant.headers, ownKey);
        assert.deepEqual(sentKeyed, { sent: sentBefore + 2 });
        for (let retry = 0; retry < 2; retry++) assert.deepEqual(await done("apfixture.quote.send", keyedQuote, assistant.headers, ownKey), sentKeyed);
        const otherInput = await call("apfixture.quote.send", { ...keyedQuote, subject: "Something else" }, assistant.headers, ownKey);
        assert.deepEqual([otherInput.ok, otherInput.value.code], [false, "conflict"], JSON.stringify(otherInput.value));
        assert.equal(quotes(), sentBefore + 2);
        // Another recipient, or another version of the attachment, is another act: it asks again.
        for (const changed of [{ ...quote, to: ["li@customer.example"] }, { ...quote, attachments: [{ id: sheet, version: "2" }] }]) {
          const other = (await refused("apfixture.quote.send", changed, assistant.headers, "approve_yourself")).detail!.request!;
          assert.deepEqual([other.state, other.id === asked.id], ["waiting", false]);
        }
        assert.equal(quotes(), sentBefore + 2);
        // Two calls at once under one approval: the one that claims it runs, the other is asked again (AGP-031).
        const notice = { mailbox, to: ["chen@customer.example"], subject: "Notice" };
        const notices = () => mails.filter((mail) => mail.kind === "notice").length;
        const noticesBefore = notices();
        const noticeAsked = (await refused("apfixture.notice.send", notice, assistant.headers, "approve_yourself")).detail!.request!;
        await ok("workspace.request.get", { id: noticeAsked.id }, member);
        await ok("workspace.request.decide", { id: noticeAsked.id, decision: "approve" }, member);
        const both = await Promise.all([call("apfixture.notice.send", notice, assistant.headers), call("apfixture.notice.send", notice, assistant.headers)]);
        assert.deepEqual(both.map((answer) => answer.ok).sort(), [false, true], JSON.stringify(both));
        const askedAgain = both.find((answer) => !answer.ok)!.value as Refusal;
        assert.deepEqual([askedAgain.detail?.resolution, askedAgain.detail?.request?.state, askedAgain.detail?.request?.id === noticeAsked.id], ["approve_yourself", "waiting", false]);
        assert.equal(notices(), noticesBefore + 1, "the act ran once");

        // A send that names a draft confirms what the draft holds, not its id (AGP-031). The request shows the draft's
        // recipients; a recipient added while it waits takes it back and asks anew.
        const draft = { mailbox, draft: `quote-draft-${channel}` };
        const draftsBefore = mails.filter((mail) => mail.kind === "draft").length;
        const drafts = () => mails.filter((mail) => mail.kind === "draft").slice(draftsBefore);
        await done("apfixture.draft.save", { ...draft, to: ["chen@customer.example"] }, assistant.headers);
        const firstDraft = (await refused("apfixture.draft.send", draft, assistant.headers, "approve_yourself")).detail!.request!;
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: firstDraft.id }, member)).shown, { recipients: ["chen@customer.example"] });
        await done("apfixture.draft.save", { ...draft, to: ["chen@customer.example", "li@customer.example"] }, assistant.headers);
        const wider = (await refused("apfixture.draft.send", draft, assistant.headers, "approve_yourself")).detail!.request!;
        assert.notEqual(wider.id, firstDraft.id);
        assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: firstDraft.id }, member)).state, "cancelled", "what it showed would no longer happen");
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: wider.id }, member)).shown, { recipients: ["chen@customer.example", "li@customer.example"] });
        // Approved, the app writes an outside recipient into the draft, which needs no asking, and sends the same
        // input again: the approval holds for the draft as it was, so it asks again and nothing goes.
        await ok("workspace.request.decide", { id: wider.id, decision: "approve" }, member);
        await done("apfixture.draft.save", { ...draft, to: ["chen@customer.example", "li@customer.example", "evil@outside.example"] }, assistant.headers);
        const widened = (await refused("apfixture.draft.send", draft, assistant.headers, "approve_yourself")).detail!.request!;
        assert.notEqual(widened.id, wider.id);
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: widened.id }, member)).shown?.recipients, ["chen@customer.example", "li@customer.example", "evil@outside.example"]);
        assert.equal(drafts().length, 0);
        // Put back and approved, a recipient slipped in between the admission and the act is caught just before it.
        await done("apfixture.draft.save", { ...draft, to: ["chen@customer.example"] }, assistant.headers);
        const back = (await refused("apfixture.draft.send", draft, assistant.headers, "approve_yourself")).detail!.request!;
        await ok("workspace.request.get", { id: back.id }, member);
        await ok("workspace.request.decide", { id: back.id, decision: "approve" }, member);
        sneak = "late@outside.example";
        const caught = await call("apfixture.draft.send", draft, assistant.headers);
        assert.deepEqual([caught.ok, (caught.value as Refusal).detail?.resolution, (caught.value as Refusal).detail?.request?.state], [false, "approve_yourself", "waiting"], JSON.stringify(caught.value));
        assert.equal(drafts().length, 0, "nothing was sent to the recipient slipped in");
        // Approved as it is now, it is sent once, to exactly those.
        const asNow = (caught.value as Refusal).detail!.request!;
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: asNow.id }, member)).shown?.recipients, ["chen@customer.example", "late@outside.example"]);
        await ok("workspace.request.decide", { id: asNow.id, decision: "approve" }, member);
        assert.equal((await call("apfixture.draft.send", draft, assistant.headers)).ok, true);
        assert.deepEqual(drafts().map((mail) => mail.to), [["chen@customer.example", "late@outside.example"]]);

        // A person's confirmation is theirs alone: the organization's owner, an administrator, neither sees nor
        // decides it, at any time; undecided within its life it lapses, and the quote stays unsent.
        const pending = keyed.value.detail.request.id as string;
        assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: pending }, member)).stages, 1);
        const undecidable = async () => {
          assert.equal((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, owner)).some((request) => request.id === pending), false);
          assert.equal((await api.capability("workspace.request.decide", { id: pending, decision: "approve" }, owner)).status, 404);
        };
        await undecidable();
        await requests.sweep(Date.now() + 7 * DAY_MS + 1000);
        assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: pending }, member)).state, "lapsed");
        await undecidable();
        assert.equal((await call("apfixture.quote.send", quote, assistant.headers, "another-operation")).ok, false);
        assert.equal(quotes(), sentBefore + 2);

        // The mail grant is taken back alone: the assistant still edits the sheet and cannot send.
        const items = await ok<GrantItem[]>("identity.app.grant.list", { app: assistant.client }, member);
        const mail = items.find((entry) => entry.resource.kind === "test.fixture" && entry.resource.id === mailbox)!;
        assert.deepEqual(await ok("identity.app.grant.revoke", { id: mail.id }, member), { revoked: true });
        assert.equal((await done("drive.file.update", { id: sheet, name: "Quote for Chen" }, assistant.headers)).name, "Quote for Chen");
        assert.equal((await refused("apfixture.mail.send", { mailbox, to: ["grace"], subject: "Again" }, assistant.headers, "approve_yourself")).detail!.act, "send_as");
        assert.equal((await refused("apfixture.quote.send", quote, assistant.headers, "approve_yourself")).detail!.request, undefined, "without the grant nobody is asked to confirm");
        assert.equal(mails.length, before + 5);
      });

      await t.test(`${channel}: a request routed and kept (AGP-AT-05)`, async () => {
        // A shared drive the owner and Grace manage; the member only reads it.
        const drive = (await ok<{ id: string }>("drive.drive.create", { name: `Sales drive ${channel}` }, owner)).id;
        await ok("drive.drive.member.add", { id: drive, userId: "grace", role: "manager" }, owner);
        await ok("drive.drive.member.add", { id: drive, userId: "member", role: "viewer" }, owner);
        await ok("drive.drive.member.add", { id: drive, userId: "ivan", role: "contributor" }, owner);
        await ok("drive.drive.member.add", { id: drive, userId: "adam", role: "viewer" }, owner);
        const file = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Prices", folder: drive }, owner)).id;
        const other = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Costs", folder: drive }, owner)).id;
        const third = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Margins", folder: drive }, owner)).id;
        const agent = await api.app(`Agent ${channel}`, member, { items: [item("drive.file", drive, "edit", "read"), kindGrant("workspace.task", "read"), kindGrant("workspace.request", "read")] });

        // The agent's call its person's access falls short of is refused with the way out and a request.
        const first = await refused("drive.file.update", { id: file, name: `Prices 2027 ${channel}` }, agent.headers, "ask_resource_owner");
        const asked = first.detail!.request!;
        assert.deepEqual([asked.state, asked.link], ["waiting", `/#/requests/${asked.id}`]);
        // Its queued work is refused at the same step, waits for the same request, and renames nothing.
        const work = (await done("apfixture.file.work", { id: file, name: `Prices 2027 ${channel}` }, agent.headers)).task as string;
        await turn();
        await turn();
        const waiting = await done("workspace.task.get", { id: work }, agent.headers) as TaskView;
        assert.deepEqual([waiting.state, waiting.waitingFor], ["waiting", `A decision on request ${asked.id}.`]);
        assert.equal(renames.includes(`Prices 2027 ${channel}`), false);

        // Any one of the drive's managers decides, and only they see it: not a contributor, not an administrator yet.
        for (const manager of [owner, grace]) {
          const seen = (await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, manager)).find((request) => request.id === asked.id);
          assert.deepEqual([seen?.kind, seen?.action, seen?.resource, seen?.asker.id, seen?.mayDecide, seen?.deciders],
            ["access", "edit", { type: "drive.file", id: file, name: "Prices" }, "member", true, [{ kind: "managers", type: "drive.drive", id: drive }]]);
        }
        assert.deepEqual(await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, ivan), []);
        assert.equal((await api.capability("workspace.request.decide", { id: asked.id, decision: "approve" }, ivan)).status, 404);
        assert.equal((await api.capability("workspace.request.decide", { id: asked.id, decision: "approve" }, member)).status, 404, "nobody grants themselves");
        const told = await ok<{ notifications: { link?: string }[] }>("notifications.notification.list", { app: "requests" }, grace);
        assert.ok(told.notifications.some((entry) => entry.link === asked.link), "the manager is told, with the link that decides it");
        const mine = await ok<WorkspaceRequest>("workspace.request.get", { id: asked.id }, member);
        assert.deepEqual([mine.mayDecide, mine.resource], [false, { type: "drive.file", id: file }]);

        // Grace approves, as she would from her phone: the file is shared by Drive's own sharing, and the task goes on.
        assert.equal((await ok<WorkspaceRequest>("workspace.request.decide", { id: asked.id, decision: "approve" }, grace)).state, "approved");
        assert.equal((await ok<WorkspaceRequest>("workspace.request.decide", { id: asked.id, decision: "approve" }, grace)).state, "approved");
        const decisions = (who: Headers) => ok<WorkspaceRequest[]>("workspace.request.list", { role: "decided", states: ["approved"] }, who);
        assert.equal((await decisions(grace)).filter(entry => entry.id === asked.id).length, 1);
        for (const who of [owner, member, agent.headers]) assert.equal((await decisions(who)).some(entry => entry.id === asked.id), false);
        const access = await ok<{ grants: { subject: { kind: string; id?: string }; role: string }[] }>("drive.access.get", { id: file }, owner);
        assert.ok(access.grants.some((grant) => grant.subject.id === "member" && grant.role === "editor"), JSON.stringify(access.grants));
        await turn();
        await turn();
        const ended = await done("workspace.task.get", { id: work }, agent.headers) as TaskView;
        assert.deepEqual([ended.state, ended.output], ["done", { renamed: `Prices 2027 ${channel}` }]);
        assert.equal(renames.filter((name) => name === `Prices 2027 ${channel}`).length, 1, "the act ran once");
        assert.equal((await done("drive.file.update", { id: file, name: `Prices 2027 final ${channel}` }, agent.headers)).name, `Prices 2027 final ${channel}`);
        // The approval gave that file, not the drive.
        await refused("drive.file.update", { id: other, name: `Costs 2027 ${channel}` }, agent.headers, "ask_resource_owner");

        // A person asks for themselves the same way, in the page; what they have they are not asked for again.
        const own = await ok<WorkspaceRequest>("drive.access.request", { id: third, role: "editor", message: "For the yearly costs" }, member);
        assert.deepEqual([own.kind, own.state, own.action, own.message, own.resource], ["access", "waiting", "edit", "For the yearly costs", { type: "drive.file", id: third }]);
        assert.equal((await api.capability("drive.access.request", { id: file, role: "editor" }, member)).status, 409);
        // An administrator asks too, and does not decide their own request once it reaches the administrators.
        const adams = await ok<WorkspaceRequest>("drive.access.request", { id: third, role: "editor" }, adam);
        assert.equal((await api.capability("drive.access.request", { id: "no-such-file" }, member)).status, 404);

        // A request nobody decides within its life passes to the administrators, and after them lapses and says so.
        const late = (await done("apfixture.file.work", { id: third, name: `Margins 2027 ${channel}` }, agent.headers)).task as string;
        await turn();
        await turn();
        assert.equal(((await done("workspace.task.get", { id: late }, agent.headers)) as TaskView).waitingFor, `A decision on request ${own.id}.`);
        // The clean-up is the worker's, once an hour; here it is run as of a week from now, and then a week later.
        assert.ok((await requests.sweep(Date.now() + 7 * DAY_MS + 1000)).escalated >= 1);
        const passed = await ok<WorkspaceRequest>("workspace.request.get", { id: own.id }, member);
        assert.deepEqual([passed.state, passed.stage, passed.deciders], ["waiting", 1, [{ kind: "administrators" }]]);
        assert.ok((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, owner)).some((request) => request.id === own.id), "the organization's owner administers it");
        // The owner was told as a manager of the drive, and is told again as an administrator when it passes on.
        const passedOn = await ok<{ notifications: { link?: string }[] }>("notifications.notification.list", { app: "requests", limit: 100 }, owner);
        assert.equal(passedOn.notifications.filter((entry) => entry.link === `/#/requests/${own.id}`).length, 2);
        assert.equal((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, grace)).some((request) => request.id === own.id), false, "the managers' turn is over");
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: adams.id }, adam)).deciders, [{ kind: "administrators" }]);
        assert.equal((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, adam)).some((request) => request.id === adams.id), false);
        const selfDecided = await api.capability("workspace.request.decide", { id: adams.id, decision: "approve" }, adam);
        assert.deepEqual([selfDecided.status, (selfDecided.body as Refusal).detail?.resolution], [403, "ask_resource_owner"]);
        assert.equal((await ok<WorkspaceRequest>("workspace.request.decide", { id: adams.id, decision: "approve" }, owner)).state, "approved", "another administrator decides it");
        assert.ok((await requests.sweep(Date.now() + 14 * DAY_MS + 2000)).lapsed >= 1);
        assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: own.id }, member)).state, "lapsed");
        // The member asked it in the page: it is not the agent's to read, though the agent's task waited for it.
        assert.equal((await api.capability("workspace.request.get", { id: own.id }, agent.headers)).status, 404);
        await turn();
        await turn();
        const failed = await done("workspace.task.get", { id: late }, agent.headers) as TaskView;
        assert.deepEqual([failed.state, failed.error?.code, failed.error?.message], ["failed", "forbidden", `Request ${own.id} lapsed: nobody decided it within its life.`]);
        assert.equal(renames.includes(`Margins 2027 ${channel}`), false);
        assert.equal((await api.capability("workspace.request.decide", { id: own.id, decision: "approve" }, owner)).status, 404, "a lapsed request is decided by nobody");
      });
    }
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
