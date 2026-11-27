import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { serviceAccountCapabilities, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import type { TaskReach } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUDIT_LOG, type AuditRecord } from "@open-workspace/server-core/audit";
import { IDENTITY } from "@open-workspace/server-core/identity";
import type { ServerModule } from "@open-workspace/server-core/module";
import { MENTION_TASK_RECORD, TASK_BEARER } from "@open-workspace/server-core/task-credentials";
import { installed } from "./modules.ts";
import { withoutTaskProviders } from "./task-stand-in.testing.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

/*
 * A call made for a person through an app, with a task's credential, or as a service account gives its result only
 * after its audit record is written, and nothing where the record cannot be written (AGP-043, AGP-070; decided on
 * issue 454, 2026-11-26). A person's own call is answered as before. The audit store is the real one of each
 * database, made to refuse every append while `failing` is set.
 */

const DOWNLOAD = "drive.file.download";
const marker = "kept-apart-" + randomUUID();

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a delegated call is answered only after its audit record", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  let failing = false;
  let notes = 0;
  const refused: AuditRecord[] = [];
  const credentials = new Map<string, { task: string; grant: string; reach: TaskReach }>();
  const fixture: ServerModule = {
    manifest: { id: "auditfixture", platform: 1, version: "1", requires: [AUDIT_LOG, IDENTITY], provides: [TASK_BEARER, MENTION_TASK_RECORD] },
    start(_context, services) {
      // The server's own store, on the database under test: an append is refused while the test says so.
      const audit = services.get(AUDIT_LOG);
      const add = audit.add.bind(audit);
      audit.add = async (record, options) => {
        if (failing) {
          refused.push(record);
          throw new Error("The audit store is out of reach.");
        }
        return add(record, options);
      };
      const identity = services.get(IDENTITY);
      const principalOf = (grant: string) => identity.delegation!(grant, { id: "member", name: "member" });
      services.provide(TASK_BEARER, async request => {
        const token = request.headers.authorization?.split(" ")[1];
        const credential = token && credentials.get(token);
        if (!credential) return;
        const principal = await principalOf(credential.grant);
        if (principal?.via) return { ...principal, via: { ...principal.via, task: credential.task } };
      });
      services.provide(MENTION_TASK_RECORD, async (workspace, task) => {
        const record = [...credentials.values()].find(entry => entry.task === task);
        const principal = record && await principalOf(record.grant);
        if (!record || !principal?.via || principal.workspace?.id !== workspace) return;
        return { id: task, workspace, connector: principal.via.client, author: principal.user.id, conversation: "room", thread: "thread",
          message: "mention", state: "running", files: record.reach.targets.map(target => target.id), reach: record.reach };
      });
      return { capabilities: [{
        definition: {
          id: "auditfixture.note.write", module: "auditfixture", version: 1, kind: "command", effect: "write", execution: "inline", idempotent: false,
          description: "Writes one note and answers how many there are.", channels: ["http", "mcp"], requires: { scopes: ["write"] },
          acts: [{ act: "edit", resource: "test.fixture" }],
          input: { type: "object", additionalProperties: false, properties: {} }, output: { type: "number" },
        },
        // A saved answer may be given again to the app that made the change.
        authorizeResult() {},
        run: () => ++notes,
      }] };
    },
  };
  try {
    const api = await accountsServer(t, {
      WORKSPACE_DATABASE: engine, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
      WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,copilot,auditfixture",
    }, [...installed, fixture], { accounts: withoutTaskProviders });
    const owner = await api.person("owner", "owner", "default", 600_000);
    const member = await api.person("member", "member", "default", 600_000);
    // An app that asked for scopes alone: its one item covers what the scopes allow, so only the record decides here.
    const app = await api.app("Reader", member);
    assert.ok(app.tokens.access_token, "the device flow issued the app's token");
    const [{ grant }] = await api.database.apps.grantsOf("member");
    const items = (await api.database.apps.grantItems(grant.id)).map(item => item.id);
    assert.equal(items.length, 1);

    /** A sheet of the member's with content saved from the page, which a program's read copies out. */
    const sheet = async (name: string) => {
      const made = await api.capability("office.document.create", { kind: "sheet", name }, member);
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const saved = await api.call("PUT", `/workspace-api/files/${made.body.id}/content`, { content: { marker, name }, preview: name }, member);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      return made.body.id as string;
    };
    const rows = async (filter: object) => {
      const listed = await api.capability("admin.audit.list", { limit: 200, ...filter }, owner);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      return listed.body as (AuditRecord & { delegation?: { client: string } })[];
    };
    const without = async <T>(work: () => Promise<T>) => {
      failing = true;
      refused.length = 0;
      try { return await work(); } finally { failing = false; }
    };

    for (const channel of ["http", "mcp"] as const) {
      /** One call as a program makes it, with everything the answer carried as text, to look for content in. */
      const call = async (id: string, input: object, who: Headers, key?: string) => {
        if (channel === "http") {
          const response = await api.capability(id, input, { ...who, ...(key ? { "idempotency-key": key } : {}) });
          return { ok: response.status === 200, status: response.status, value: response.body, raw: JSON.stringify(response.body) };
        }
        const response = await api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: { ...input, ...(key ? { idempotencyKey: key } : {}) } }, who);
        const raw = JSON.stringify(response.body);
        if (response.status !== 200) return { ok: false, status: response.status, value: response.body.error?.data, raw };
        const result = response.body.result;
        if (result.isError) return { ok: false, status: 200, value: result.structuredContent, raw };
        let value = result.content[0].text;
        try { value = JSON.parse(value); } catch { /* A file may answer with text. */ }
        return { ok: true, status: 200, value, raw };
      };
      const withheld = async (id: string, input: object, who: Headers, key?: string) => {
        const answer = await call(id, input, who, key);
        assert.equal(answer.ok, false, id);
        assert.equal(answer.value?.code, "unavailable", answer.raw);
        assert.ok(!answer.raw.includes(marker), "the content is not in the answer");
        if (channel === "http") assert.equal(answer.status, 503);
        return answer.value;
      };
      const scenario = (name: string, run: () => Promise<void>) => t.test(channel + ": " + name, run);

      await scenario("an app's read is withheld while its record cannot be written, and the person's own read is not", async () => {
        const id = await sheet("Read through an app " + channel);
        const first = await call("drive.file.read", { id }, app.headers);
        assert.equal(first.ok, true, first.raw);
        assert.ok(first.raw.includes(marker));
        const before = (await rows({ capability: DOWNLOAD, resource: id })).length;
        assert.equal(before, 1, "a program's read of content is recorded as a download");

        await without(async () => {
          const refusal = await withheld("drive.file.read", { id }, app.headers);
          assert.equal(refusal.retryable, true);
          assert.ok(refused.some(record => record.capability === DOWNLOAD && record.delegation?.client === app.client), "the record was tried first");
          // The person's own calls are answered as before: from a capability, and from the page's own route.
          const own = await call("drive.file.read", { id }, member);
          assert.equal(own.ok, true, own.raw);
          assert.ok(own.raw.includes(marker));
          const page = await api.call("GET", `/workspace-api/files/${id}/content`, undefined, member);
          assert.equal(page.status, 200);
          assert.ok(JSON.stringify(page.body).includes(marker));
          assert.equal((await api.capability("drive.file.update", { id, name: "Renamed " + channel }, member)).status, 200);
          // The app's own token on the page's route is the app's call all the same.
          const direct = await api.call("GET", `/workspace-api/files/${id}/content`, undefined, app.headers);
          assert.equal(direct.status, 503, JSON.stringify(direct.body));
          assert.equal(direct.body.code, "unavailable");
          assert.ok(!JSON.stringify(direct.body).includes(marker));
        });
        assert.equal((await rows({ capability: DOWNLOAD, resource: id })).filter(row => row.delegation).length, before, "nothing withheld left a record of a copy");
        const again = await call("drive.file.read", { id }, app.headers);
        assert.equal(again.ok, true, again.raw);
      });

      await scenario("an app's change that could not be recorded says so, is made once, and is recorded when asked again with its key", async () => {
        const key = "note-" + channel + "-" + randomUUID();
        const made = notes;
        await without(async () => {
          const refusal = await withheld("auditfixture.note.write", {}, app.headers, key);
          assert.equal(refusal.retryable, false, "a change that was made is not simply sent again");
          assert.match(refusal.hint, /same idempotency key/);
        });
        assert.equal(notes, made + 1);
        const again = await call("auditfixture.note.write", {}, app.headers, key);
        assert.equal(again.ok, true, again.raw);
        assert.equal(Number(again.value), made + 1);
        assert.equal(notes, made + 1, "the same key made no second change");
        const recorded = (await rows({ capability: "auditfixture.note.write" })).filter(row => row.outcome === "done" && row.delegation?.client === app.client);
        assert.ok(recorded.length >= 1);
        // A refusal that cannot be recorded is answered as unavailable too: an unseen probe learns nothing.
        await without(async () => {
          await withheld("drive.file.read", { id: "no-such-file" }, app.headers);
        });
        assert.equal((await call("drive.file.read", { id: "no-such-file" }, app.headers)).value?.code, "not_found");
      });

      await scenario("a task's credential reads nothing while its record cannot be written", async () => {
        const id = await sheet("Read by a task " + channel);
        const task = randomUUID();
        const token = randomUUID();
        const target = { workspace: "default", type: "drive.file", id };
        credentials.set(token, { task, grant: grant.id, reach: { capability: "drive.file.read", channel, targets: [target],
          uses: [{ resource: target, action: "read" }], acts: [{ act: "read", resource: "drive.file" }], items } });
        const headers = bearer(token);
        const first = await call("drive.file.read", { id }, headers);
        assert.equal(first.ok, true, first.raw);
        await without(async () => {
          await withheld("drive.file.read", { id }, headers);
          // Outside its reach it is refused; a refusal that leaves no record is answered as unavailable.
          await withheld("drive.file.update", { id, name: "Changed" }, headers);
        });
        const mine = (await rows({})).filter(row => row.taskId === task);
        assert.deepEqual(mine.map(row => [row.capability, row.outcome]).sort(), [[DOWNLOAD, "done"], ["drive.file.read", "done"]]);
        const outside = await call("drive.file.update", { id, name: "Changed" }, headers);
        assert.deepEqual([outside.value?.code, outside.value?.detail?.resolution], ["forbidden", "approve_yourself"]);
      });

      await scenario("a service account reads nothing while its record cannot be written", async () => {
        const id = await sheet("Read by a service account " + channel);
        const issued = await api.capability(serviceAccountCapabilities.create.id, { name: "Auditor " + channel, purpose: "Read one sheet", responsible: "owner" }, owner);
        assert.equal(issued.status, 200, JSON.stringify(issued.body));
        const { account, credential } = issued.body as ServiceAccountIssue;
        const tokens = await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret! });
        assert.equal(tokens.status, 200);
        const service = bearer(tokens.body.access_token);
        assert.equal((await api.capability("drive.access.grant", { id, subject: { kind: "user", id: account.id }, role: "viewer" }, member)).status, 200);
        const first = await call("drive.file.read", { id }, service);
        assert.equal(first.ok, true, first.raw);
        assert.ok(first.raw.includes(marker));
        await without(async () => {
          await withheld("drive.file.read", { id }, service);
          assert.ok(refused.some(record => record.capability === DOWNLOAD && record.actor.id === account.id));
        });
        assert.equal((await rows({ capability: DOWNLOAD, resource: id })).filter(row => row.actor.id === account.id).length, 1);
      });
    }
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
