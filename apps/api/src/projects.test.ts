import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import { PROJECT_CAPABILITIES as caps, type GoalBinding, type ProjectIdentitySnapshot, type ProjectRecord } from "@open-workspace/core/projects";
import { accountsServerOn, type Headers } from "./testing.ts";

interface ProjectList { goals: ProjectRecord[] }
interface ProjectMaterial { nativeRevision: number; snapshot: unknown }

const change = ({ id, version }: ProjectRecord) => ({ projectId: id, expectedVersion: version });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: projects retain readable Office versions and enforce ownership and access over HTTP and MCP`, async context => {
    const api = await accountsServerOn(context, engine, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    const owner = await api.person("ada", "member");
    const colleague = await api.person("grace", "owner");
    const participant = await api.person("bob", "member");
    const guest = await api.person("guest", "guest");
    await api.organization("neighbor", "Neighbor");
    const outsider = await api.person("linus", "owner", "neighbor");
    const assistant = await api.app("Project assistant", owner);

    async function http<T>(id: string, input: object, who: Headers = owner): Promise<T> {
      const response = await api.capability(id, input, who);
      assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
      return response.body as T;
    }
    async function tool<T>(id: string, input: object): Promise<T> {
      const invoke = () => api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers);
      let response = await invoke();
      if (response.body.result?.isError && await api.confirm(response.body.result.structuredContent, owner)) {
        response = await invoke();
      }
      const result = response.body.result;
      assert.ok(response.status === 200 && result && !result.isError, `${id}: ${JSON.stringify(response.body)}`);
      return JSON.parse(result.content[0].text) as T;
    }
    async function assertDenied(id: string, input: object, who: Headers) {
      const response = await api.capability(id, input, who);
      assert.ok(response.status === 403 || response.status === 404, `${id}: ${response.status} ${JSON.stringify(response.body)}`);
    }
    assert.equal((await http<ProjectIdentitySnapshot>(caps.identityMe, {}, guest)).canInitiateGoal, false);
    assert.equal((await api.capability(caps.goalCreate, { title: "Guest project" }, guest)).status, 501);
    await http(caps.policySet, { mode: "scoped", userIds: ["grace"] }, colleague);
    assert.equal((await http<ProjectIdentitySnapshot>(caps.identityMe, {})).canInitiateGoal, false);
    assert.equal((await api.capability(caps.goalCreate, { title: "Restricted" }, owner)).status, 403);
    await http(caps.policySet, { mode: "everyone" }, colleague);
    assert.equal((await api.capability(caps.goalCreate, { title: "   " }, owner)).status, 400);

    assert.equal((await http<ProjectIdentitySnapshot>(caps.identityMe, {})).canInitiateGoal, true);

    // Open the sheet as its author before writing. Pin the first populated revision, then advance the live one.
    const made = await api.call("POST", routes.files, { kind: "sheet", name: "Renewal terms", parentId: null }, colleague);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const fileId = made.body.id as string;
    assert.equal((await api.call("POST", `/workspace-api/files/${fileId}/unit`, {}, colleague)).status, 200);
    const write = (value: string) => http("office.sheet.write", { id: fileId, cell: "A1", rows: [[value]] }, colleague);
    await write("First offer");
    const { nativeRevision: revision } = await http<{ nativeRevision: number }>("office.version.current", { id: fileId }, colleague);
    assert.ok(Number.isInteger(revision) && revision > 0);
    await write("Revised offer");
    const snapshot = { id: fileId, nativeRevision: revision };
    const historical = await http<{ nativeRevision: number; currentRevision: number; snapshot: unknown }>("office.version.snapshot", snapshot, colleague);
    assert.equal(historical.nativeRevision, revision);
    assert.ok(historical.currentRevision > revision);
    assert.match(JSON.stringify(historical.snapshot), /First offer/);
    const share = { id: fileId, subject: { kind: "user", id: "ada" } };
    const grant = () => http("drive.access.grant", { ...share, role: "viewer" }, colleague);

    for (const run of [http, tool]) {
      const project = await run<ProjectRecord>(caps.goalCreate, { title: "Annual renewal", summary: "Review terms" });
      const projectId = project.id;
      const get = () => run<ProjectRecord>(caps.goalGet, { projectId });
      assert.equal(project.ownerId, "ada");
      assert.equal(project.state, "active");
      assert.equal(project.canManage, true);
      assert.equal(project.primaryDecisionId, undefined);
      assert.deepEqual(project.decisionIds, []);
      assert.deepEqual(project.bindings, []);
      assert.deepEqual((await run<ProjectList>(caps.goalList, { scope: "mine" })).goals.map(row => row.id), [projectId]);

      for (const who of [participant, outsider]) {
        assert.deepEqual((await http<ProjectList>(caps.goalList, {}, who)).goals, []);
        await assertDenied(caps.goalGet, { projectId }, who);
        await assertDenied(caps.goalUpdate, { projectId, title: "Other" }, who);
      }
      assert.equal((await api.capability(caps.goalRemove, change(project), owner)).status, 412);
      const edited = await run<ProjectRecord>(caps.goalUpdate, { ...change(project), title: "Annual terms", summary: "Review quote" });
      assert.equal(edited.version, project.version + 1);
      assert.equal(edited.title, "Annual terms");
      assert.equal(edited.summary, "Review quote");
      assert.equal((await api.capability(caps.goalUpdate, { ...change(project), title: "Stale" }, owner)).status, 412);

      const participants = [{ userId: "bob", role: "contributor", responsibility: "Pricing" }];
      const shared = await run<ProjectRecord>(caps.goalParticipantsSet, { projectId, participants });
      assert.equal(shared.participants.find(p => p.userId === "bob")?.responsibility, "Pricing");
      const joined = await http<ProjectRecord>(caps.goalGet, { projectId }, participant);
      assert.equal(joined.canEdit, true);
      assert.equal(joined.canManage, false);
      await assertDenied(caps.goalTransfer, { ...change(shared), newOwnerId: "bob" }, participant);
      assert.equal((await api.capability(caps.goalTransfer, { ...change(shared), newOwnerId: "grace" }, owner)).status, 400);

      // A project grant does not convey read access to Drive or the retained copy.
      const resource = { workspace: project.workspaceId, type: "drive.file", id: fileId };
      const pin = { projectId, resource, bindingRole: "primary_artifact", pinnedNativeRevision: revision };
      await assertDenied(caps.goalBind, pin, owner);
      await grant();
      await assertDenied(caps.goalBind, { ...pin, pinnedNativeRevision: historical.currentRevision + 1 }, owner);
      const original = await run<GoalBinding>(caps.goalBind, pin);
      assert.equal(original.pinnedRevision, `collab:${revision}`);
      assert.equal((await run<GoalBinding>(caps.goalBind, pin)).id, original.id);
      const latest = await run<GoalBinding>(caps.goalBind, { projectId, resource, bindingRole: "supporting" });
      assert.equal(latest.pinnedNativeRevision, historical.currentRevision);
      assert.notEqual(latest.id, original.id);
      const linked = await get();
      assert.equal(linked.bindings.length, 2);
      assert.ok(linked.bindings.every(binding => binding.retained));
      const read = { projectId, bindingId: original.id };
      const stored = await run<ProjectMaterial>(caps.materialRead, read);
      assert.equal(stored.nativeRevision, revision);
      assert.match(JSON.stringify(stored.snapshot), /First offer/);
      assert.doesNotMatch(JSON.stringify(stored.snapshot), /Revised offer/);
      assert.match(JSON.stringify((await run<ProjectMaterial>(caps.materialRead, { projectId, bindingId: latest.id })).snapshot), /Revised offer/);
      assert.deepEqual((await http<ProjectRecord>(caps.goalGet, { projectId }, participant)).bindings, []);
      await assertDenied(caps.materialRead, read, participant);
      assert.equal((await api.capability(caps.goalUnbind, { projectId, resource }, owner)).status, 400);
      assert.deepEqual(await run(caps.goalUnbind, { projectId, resource, bindingId: latest.id }), { removed: true });
      await assertDenied(caps.materialRead, { projectId, bindingId: latest.id }, owner);
      const unlinked = await get();
      assert.deepEqual(unlinked.bindings.map(b => b.id), [original.id]);

      // Transferring ownership does not expose a file the successor cannot read.
      const transferred = await run<ProjectRecord>(caps.goalTransfer, { ...change(unlinked), newOwnerId: "bob" });
      assert.equal(transferred.ownerId, "bob");
      assert.equal(transferred.canManage, false);
      assert.equal(transferred.participants.find(p => p.userId === "ada")?.role, "contributor");
      const asOwner = await http<ProjectRecord>(caps.goalGet, { projectId }, participant);
      assert.equal(asOwner.canManage, true);
      assert.deepEqual(asOwner.bindings, []);
      await assertDenied(caps.materialRead, read, participant);
      await http(caps.goalTransfer, { ...change(asOwner), newOwnerId: "ada" }, participant);

      const archived = await run<ProjectRecord>(caps.goalArchive, { projectId });
      assert.equal(archived.state, "archived");
      assert.equal(archived.canEdit, false);
      assert.equal((await api.capability(caps.goalBind, pin, owner)).status, 412);
      assert.equal((await api.capability(caps.goalRemove, change(project), owner)).status, 412);
      await assertDenied(caps.goalRemove, change(archived), participant);
      await http("drive.access.revoke", share, colleague);
      const hidden = await get();
      assert.deepEqual(hidden.bindings, []);
      assert.deepEqual(hidden.archiveSnapshot?.bindings, []);
      assert.doesNotMatch(JSON.stringify((await run<ProjectList>(caps.goalList, { state: "archived" })).goals), /Renewal terms/);
      await assertDenied(caps.materialRead, read, owner);
      await grant();
      assert.deepEqual(await run(caps.materialRead, read), stored);
      const reopened = await run<ProjectRecord>(caps.goalReopen, { projectId });
      assert.equal(reopened.state, "active");
      const final = await run<ProjectRecord>(caps.goalArchive, { projectId });
      assert.deepEqual(await run(caps.goalRemove, change(final)), { id: projectId });
      assert.equal((await api.capability(caps.goalGet, { projectId }, owner)).status, 404);
      await assertDenied(caps.materialRead, read, owner);
      assert.deepEqual((await run<ProjectList>(caps.goalList, {})).goals, []);
      await http("drive.access.revoke", share, colleague);
    }
    assert.equal((await api.capability("office.version.snapshot", snapshot, colleague)).status, 200);

    const review = await http<ProjectRecord>(caps.goalCreate, { title: "Renewal review", createPrimaryDecision: false });
    const template = await http<{ id: string }>("approvals.template.create", {
      slug: "renewal-check", name: "Check renewal", description: "Review the proposed terms",
      formSchema: { fields: [{ id: "note", label: "Purpose", type: "short_text", required: true }] },
      chainSpec: { nodes: [{
        id: "review", kind: "step", label: "Review", mode: "any_one", target: { kind: "users", userIds: ["grace"] },
      }] },
    }, colleague);
    await http("approvals.template.publish", { id: template.id }, colleague);
    const submitted = [];
    for (const title of ["Renewal budget", "Final contract"]) {
      const { approval, binding } = await http<{ approval: { id: string }; binding: GoalBinding }>(caps.goalApprovalStart, {
        projectId: review.id, title, templateId: template.id, formValues: { note: title },
      });
      assert.equal(binding.resource.id, approval.id);
      assert.equal(binding.resource.type, "approvals.request");
      submitted.push(approval.id);
    }
    assert.notEqual(submitted[0], submitted[1]);
    const updated = await http<ProjectRecord>(caps.goalGet, { projectId: review.id });
    assert.deepEqual(updated.bindings.map(row => row.resource.id).sort(), submitted.sort());
    await http(caps.goalShareGrant, { projectId: review.id, subject: { kind: "user", id: "bob" }, role: "commenter" });
    const identity = await http<ProjectIdentitySnapshot>(caps.identityMe, {}, participant);
    assert.equal(identity.activeGoals.find(item => item.id === review.id)?.canCollectEvidence, true);
    const safe = await http<ProjectRecord>(caps.goalGet, { projectId: review.id }, participant);
    assert.deepEqual(safe.bindings, []);
  });
}
