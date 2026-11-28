import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileSavedEvent } from "@open-workspace/core/files";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { files } from "./index.ts";

test("the saved-file event distinguishes an explicitly identified personal binary upload from other saves (SET-024)", async () => {
  const events = createEvents({ outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }) });
  events.declare("files", files.manifest.events!);
  const person: ExecutionContext = { actor: { id: "ada", name: "Ada", kind: "person" }, workspace: "acme", channel: "http", scopes: ["write"], requestId: "save" };
  const base = { id: "annual-report", kind: "upload", revision: 5 };
  const publish = (data: object) => events.publish(person, fileSavedEvent.type, data, { subject: base.id });
  assert.deepEqual((await publish(base)).data, base);
  assert.deepEqual((await publish({ ...base, personalUpload: true })).data, { ...base, personalUpload: true });
  for (const data of [{ ...base, personalUpload: false }, { ...base, personalUpload: "true" }, { ...base, kind: "doc", personalUpload: true }]) {
    await assert.rejects(publish(data), /does not fit its declaration/);
  }
});
