import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorQuoteOf } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import { memoryProjectGovernanceRepository } from "./governance-repository.ts";
import { projectCommunication } from "./communication.ts";
import type { PreservedMaterial, ProjectMaterials } from "./material-repository.ts";
import { memoryProjectsRepository } from "./project-repository.ts";
import { createProjectsService } from "./project-service.ts";
import { memoryProjectRecordsRepository } from "./repository.ts";
import { createProjectRecordsService } from "./service.ts";

const owner: ExecutionContext = {
  workspace: "default", role: "member", scopes: ["read", "write"], channel: "http", requestId: "source",
  actor: { kind: "person", id: "ada", name: "Ada" },
};
const viewer: ExecutionContext = { ...owner, actor: { kind: "person", id: "bob", name: "Bob" } };

async function fixture() {
  const changes: unknown[] = [];
  const events = {
    async publish(_caller: unknown, _event: string, data: unknown) { changes.push(data); },
  } as unknown as Events;
  const store = new Map<string, PreservedMaterial>();
  const repository: ProjectMaterials = {
    async insert(item) { store.set(item.bindingId, item); },
    async find(_workspace, _project, id) { return store.get(id); },
    async release(_workspace, _project, id) { store.delete(id); },
    async savedIds() { return [...store.keys()]; },
  };
  const message = { sender: { id: "author" }, id: "note", conversation: "room", text: "First offer", sentAt: 100 };
  const state = { changed: false, temporary: false, withdrawn: false, protected: false, readable: true, held: false };
  const registry = {
    definitions: () => ["chat.message.get", "mail.anchor.resolve", "office.comment.list"]
      .map(id => ({ id, kind: "query", effect: "none" })),
    async execute(id: string, _input: object, context: ExecutionContext) {
      if (context.actor.id !== owner.actor.id || !state.readable) throw new WorkspaceError("forbidden", "Private source.");
      if (id === "chat.message.get") return {
        ...message, ...(state.temporary ? { expiresAt: 1000 } : {}),
        ...(state.changed ? { edited: 200, text: "Second offer" } : {}),
        ...(state.withdrawn ? { removed: { at: 300 } } : {}),
      };
      if (id === "mail.anchor.resolve") return { status: "exact", matchedText: "Email offer", resolvedRevision: "mail-digest" };
      if (id === "office.comment.list") return { id: "file", threads: [
        { threadId: "thread", place: { sheetId: "sheet" }, comments: [
          { commentId: "first", text: "Separate reply", createdAt: 10 },
          { commentId: "selected", text: "File offer", createdAt: 20 },
        ] },
      ] };
      throw new Error("Unexpected read");
    },
  } as unknown as CapabilityRegistry;
  const communication = projectCommunication({
    repository,
    registry: () => registry,
    documents: () => ({
      async entry() { return { id: "file", owner: "author", sharedDriveId: "legal" }; },
      async find() { return { id: "file", protected: state.protected }; },
      async allowed() { return true; },
    }) as unknown as Documents,
  });
  const projectRecordsRepository = memoryProjectRecordsRepository();
  const service = createProjectsService({
    projectRecordsRepository, events, goalsRepository: memoryProjectsRepository(),
    decisionsService: createProjectRecordsService({ repository: projectRecordsRepository, events }),
    communication, goalPolicy: () => undefined, savedIds: repository.savedIds,
    governanceRepository: memoryProjectGovernanceRepository(),
    retention: () => ({
      async canDeleteByPolicy(_context, input) {
        if (state.held && input.app === "chat" && input.userIds?.includes("author")) return { allowed: false };
        if (state.held && input.app === "drive" && input.containerId === "legal") return { allowed: false };
        return { allowed: !(state.held && input.app === "mail" && input.resourceId === "email" && input.containerId === "sales@example.test") };
      },
    }) as RetentionPort,
    release: (context, binding) => repository.release(context.workspace, binding.projectId, binding.id),
  });
  const project = await service.createGoal(owner, {
    title: "Renewal", participants: [{ userId: "bob", role: "contributor" }],
  });
  const get = (context = owner) => service.getGoal(context, project.id);
  return { service, get, project, store, changes, state };
}

test("a project keeps only the selected message and checks source access after edits and withdrawal", async () => {
  const { service, get, project, state, changes, store } = await fixture();
  const input = {
    resource: { workspace: owner.workspace, type: "chat.message", id: "note" },
    bindingRole: "supporting" as const, pinnedRevision: "100",
    communication: { kind: "message" as const, conversation: "room", quote: { exact: "First offer" } },
  };
  state.temporary = true;
  await assert.rejects(service.bindResource(owner, project.id, input), { code: "not_found" });
  state.temporary = false;
  await assert.rejects(service.bindResource(viewer, project.id, input), { code: "forbidden" });
  await assert.rejects(service.bindResource(owner, project.id, { ...input, pinnedRevision: "99" }), { code: "not_found" });
  const linked = await service.bindResource(owner, project.id, input);
  assert.equal((await service.bindResource(owner, project.id, input)).id, linked.id);
  assert.equal(store.size, 1);
  assert.doesNotMatch(JSON.stringify(changes), /First offer|room|"note"/);
  state.held = true;
  await assert.rejects(service.unbindResource(owner, project.id, linked.resource, linked.id), { code: "conflict" });
  state.held = false;
  state.changed = true;
  const [original] = (await get()).bindings;
  assert.equal(anchorQuoteOf(original.communication!.anchor)?.exact, "First offer");
  assert.equal(original.retained, true);
  assert.deepEqual((await get(viewer)).bindings, []);
  const archived = await service.archiveGoal(owner, project.id);
  assert.doesNotMatch(JSON.stringify(archived.archiveSnapshot), /First offer|room|"note"/);
  state.withdrawn = true;
  assert.deepEqual((await get()).bindings, []);
  assert.deepEqual((await get()).archiveSnapshot?.bindings, []);
});

test("mail and comment links verify the exact text, omit surrounding content and honor source restrictions", async () => {
  const { service, get, project, state, changes, store } = await fixture();
  const mailboxId = "sales@example.test";
  const mail = {
    resource: { workspace: owner.workspace, type: "mail.message", id: JSON.stringify([mailboxId, "email"]) },
    bindingRole: "supporting" as const,
    communication: {
      kind: "mailPart" as const, mailboxId, messageId: "email", mimePart: "text/plain", startOffset: 4,
      quote: { exact: "Email offer", prefix: "Secret", suffix: "Private" },
    },
  };
  await assert.rejects(service.bindResource(owner, project.id, {
    ...mail, communication: { ...mail.communication, quote: { exact: "Substitution" } },
  }), { code: "not_found" });
  const linked = await service.bindResource(owner, project.id, mail);
  const file = {
    resource: { workspace: owner.workspace, type: "drive.file", id: "file" },
    bindingRole: "supporting" as const,
    communication: { kind: "comment" as const, subUnitId: "sheet", threadId: "thread", commentId: "selected", quote: { exact: "File offer" } },
  };
  state.protected = true;
  await assert.rejects(service.bindResource(owner, project.id, file), { code: "not_found" });
  state.protected = false;
  const comment = await service.bindResource(owner, project.id, file);
  assert.equal((await get()).bindings.length, 2);
  assert.doesNotMatch(JSON.stringify([...store.values()]), /Secret|Private|Separate reply/);
  assert.doesNotMatch(JSON.stringify(changes), /sales@example|Email offer|File offer/);
  assert.deepEqual((await get(viewer)).bindings, []);
  state.readable = false;
  assert.deepEqual((await get()).bindings, []);
  state.readable = true;
  state.held = true;
  await assert.rejects(service.unbindResource(owner, project.id, linked.resource, linked.id), { code: "conflict" });
  await assert.rejects(service.unbindResource(owner, project.id, comment.resource, comment.id), { code: "conflict" });
  assert.equal(store.has(linked.id), true);
  assert.equal((await get()).bindings.length, 2);
  assert.deepEqual((await get(viewer)).bindings, []);
  state.held = false;
  await service.unbindResource(owner, project.id, linked.resource, linked.id);
  assert.equal(store.has(linked.id), false);
  assert.equal(store.size, 1);
});
