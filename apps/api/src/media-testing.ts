import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import fastify from "fastify";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/* What the tests of image files share: pictures, a stand-in for the picture renderer, and a workspace with Drive and media. */

export const le16 = (value: number) => [value & 255, (value >> 8) & 255], le32 = (value: number) => [...le16(value), ...le16(value >>> 16)];
const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
/** The header of a PNG of this size, and enough after it to be one for whoever reads no pixels. */
export const png = (width: number, height: number, note = "") => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([...be32(13), ...Buffer.from("IHDR"), ...be32(width), ...be32(height), 8, 6, 0, 0, 0, 0, 0, 0, 0]),
  Buffer.from([...be32(note.length + 10), ...Buffer.from("IDAT")]), deflateSync(Buffer.from("x")), Buffer.from(note), Buffer.alloc(8)]);
export async function renderer(context: TestContext) {
  const orders: { order: any; bytes: Buffer; headers: Record<string, unknown> }[] = [];
  // `heic` stands for a service whose operator added a reader for HEIC (decision 0103, point 4).
  const state = { busy: 0, away: false, heic: false };
  const provider = fastify({ bodyLimit: 8 * 1024 * 1024 });
  provider.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  provider.post<{ Body: Buffer }>("/picture/draw", (request, reply) => {
    if (state.away) return reply.code(503).send({});
    if (state.busy > 0) { state.busy--; return reply.code(429).header("retry-after", "1").send({}); }
    const order = JSON.parse(String(request.headers["x-picture-order"]));
    orders.push({ order, bytes: request.body, headers: request.headers });
    if (request.body.includes("damaged")) return reply.code(422).send({ reason: "decode" });
    if (request.body.includes("ftypheic") && !state.heic) return reply.code(422).send({ reason: "heic" });
    if (request.body.includes("ftypheic")) return reply.type(order.type).header("x-picture-source-size", "30,40").send(png(30, 40));
    if (order.canvas) return reply.type(order.type).header("x-picture-source-size", `${order.source.width},${order.source.height}`).send(png(order.canvas.width, order.canvas.height));
    const { width, height } = order.source ?? (request.body[0] === 0x49 ? { width: 40, height: 20 } : { width: 1, height: 1 });
    return reply.type(order.type).header("x-picture-source-size", `${width},${height}`).send(order.type === "image/png" ? png(Math.round(order.transform?.frame.width ?? width), Math.round(order.transform?.frame.height ?? height)) : Buffer.from(`drawn as ${order.type}`));
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => provider.close());
  return { address, orders, state };
}

const MODULES = "admin,organization,authorization,files,drive,media";
export async function workspace(context: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let app: Awaited<ReturnType<typeof accountsServer>>;
  try {
    app = await accountsServer(context, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...variables,
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
  } finally {
    // The embedded worker finishes before its database stops.
    if (pg) context.after(() => pg.stop());
  }
  const ended = async (id: string, who: Headers) => {
    for (const deadline = Date.now() + 30_000; ;) {
      const task = (await app.capability("workspace.task.get", { id }, who)).body;
      if (["done", "failed", "cancelled"].includes(task.state)) return task;
      assert.ok(Date.now() < deadline, `The task stayed ${task.state}: ${JSON.stringify(task)}`);
      await wait(40);
    }
  };
  return {
    app, ended,
    /** Runs a capability that answers with a task, to its end. */
    async run(id: string, input: object, who: Headers) {
      const asked = await app.capability(id, input, who);
      assert.equal(asked.body.kind, "workspace.capability.run", `${id}: ${JSON.stringify(asked.body)}`);
      return ended(asked.body.id, who);
    },
    async upload(name: string, mediaType: string, bytes: Buffer, who: Headers, parentId: string | null = null) {
      const made = await app.call("POST", routes.files, { kind: "upload", name, parentId, mediaType, size: bytes.length }, who);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const put = await app.server.app.inject({ method: "PUT", url: routes.fileBytes(made.body.id), headers: { ...who, "content-type": "application/octet-stream" }, payload: bytes });
      assert.equal(put.statusCode, 200, put.body);
      return made.body.id as string;
    },
    bytes: async (id: string, who: Headers) => (await app.server.app.inject({ method: "GET", url: routes.fileContent(id), headers: who })).rawPayload,
    listed: async (who: Headers) => (await app.call("GET", routes.files, undefined, who)).body as { id: string; name: string; kind: string; parentId: string | null; preview?: string; trashedAt?: number }[],
    told: async (type: string) => (await app.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>),
  };
}
