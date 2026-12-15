import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentFace } from "@open-workspace/core/agent-face";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { createFaceImages } from "./face-image.ts";
import { memoryCopilot } from "./memory.ts";
import { createPolicy, policySettings } from "./policy.ts";
import { createAgents } from "./workspace-agent.ts";

const face: AgentFace = { shape: "ghost", color: "#9334e6", eyes: "#ffffff" };
const key = "v1-ghost-9334e6-ffffff-idle.png";

function profiles(prepareFace: (face: AgentFace) => Promise<void>) {
  const repository = memoryCopilot();
  const config = memoryConfig();
  const configuration = createConfiguration({ definitions: policySettings, repository: config,
    secrets: sealedSecrets(config, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const context: ExecutionContext = {
    workspace: "test", role: "member", actor: { kind: "person", id: "ada", name: "Ada" },
    scopes: ["read", "write"], channel: "http", requestId: "profile",
  };
  const agents = createAgents({ repository, configuration, policy: createPolicy(configuration, () => undefined), prepareFace });
  return { agents, context, repository };
}

test("a concurrent status read can find the first profile before its picture finishes", async () => {
  let visible: string | undefined;
  const { agents, context, repository } = profiles(async () => {
    visible = (await repository.agent(context.workspace, context.actor.id))?.id;
  });
  const first = await agents.get(context);
  assert.equal(visible, first.id);
});

test("an older profile backfills once, keeps its version and ignores unrelated edits", async t => {
  const files = memoryBlobStores().area("agent-faces");
  const draw = t.mock.fn(async () => Buffer.from("picture"));
  const { agents, context, repository } = profiles(createFaceImages(files, draw).prepare);
  await repository.putAgent({ workspace: "test", person: "ada", id: "agent-ada", name: "Mochi", persona: "calm",
    face, version: 1, createdAt: 100, updatedAt: 100 }, 0);
  const read = t.mock.method(files, "read");
  read.mock.mockImplementationOnce(async () => assert.fail("temporarily unavailable"));
  assert.equal((await agents.get(context)).version, 1);
  assert.equal(draw.mock.callCount(), 0);
  assert.equal((await agents.get(context)).version, 1);
  assert.ok(await files.stat(key));
  const renamed = await agents.update(context, { expectedVersion: 1, name: "Atlas" });
  await agents.update(context, { expectedVersion: renamed.version, face: { ...face, eyes: "#000000" } });
  assert.equal(draw.mock.callCount(), 2);
  await agents.update(context, { expectedVersion: 3, face });
  assert.equal(draw.mock.callCount(), 2);
});

test("a saved menu face survives eviction and a cold server without drawing again", async t => {
  const files = memoryBlobStores().area("agent-faces");
  const begin = t.mock.method(files, "begin");
  const draw = t.mock.fn(async (design: AgentFace) => Buffer.from(design.color));
  const images = createFaceImages(files, draw);
  await Promise.all([images.prepare(face), images.prepare({ ...face, color: "#9334E6" })]);
  assert.equal(draw.mock.callCount(), 1);
  assert.equal(begin.mock.callCount(), 1);

  // Public requests can evict the picture but cannot persist arbitrary designs.
  for (let i = 0; i < 512; i++) {
    await images.load({ ...face, color: "#" + i.toString(16).padStart(6, "0") }, "idle");
  }
  assert.equal(images.cached(face, "idle"), undefined);
  assert.equal((await images.load(face, "idle")).png.toString(), face.color);
  assert.equal(draw.mock.callCount(), 513);
  const cold = createFaceImages(files, async () => assert.fail("the renderer must not run on a cold read"));
  await cold.prepare(face);
  assert.equal(cold.cached(face, "idle")?.png.toString(), face.color);
  assert.equal(begin.mock.callCount(), 1);
});

test("a public drawing becomes durable only on save, and a failed write can be retried", async t => {
  const files = memoryBlobStores().area("agent-faces");
  const draw = t.mock.fn(async () => Buffer.from("picture"));
  const images = createFaceImages(files, draw);
  await images.load(face, "idle");
  assert.equal(await files.stat(key), undefined);
  const begin = t.mock.method(files, "begin");
  begin.mock.mockImplementationOnce(async () => assert.fail("store offline"));
  await assert.rejects(images.prepare(face), /store offline/);
  await images.prepare(face);
  assert.equal(draw.mock.callCount(), 1);
  assert.equal((await files.stat(key))?.size, "picture".length);
  const offline = createFaceImages({ ...files, async read() { assert.fail("read unavailable"); } }, draw);
  await assert.rejects(offline.prepare(face), /read unavailable/);
  assert.equal(draw.mock.callCount(), 1);
});

test("two servers saving the same appearance share a write-once object", async () => {
  const files = memoryBlobStores().area("agent-faces");
  const first = createFaceImages(files);
  const second = createFaceImages(files);
  await Promise.all([first.prepare(face), second.prepare(face)]);
  assert.ok(await files.stat(key));
  assert.deepEqual(first.cached(face, "idle")?.png, second.cached(face, "idle")?.png);
  assert.equal(first.cached(face, "idle")?.png.readUInt32BE(16), 96);
});
