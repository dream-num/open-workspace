import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { pictureCapabilities, type PicturesOptions } from "./pictures.ts";

/*
 * What `media.image.create` does with the file it began when it cannot end, where a queue may have given the work to
 * another attempt meanwhile. The rest of it is tested over HTTP and MCP (apps/api/src/media-pictures.test.ts).
 */

const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...Buffer.from("IHDR"), ...be32(64), ...be32(32), 8, 6, 0, 0, 0, 0, 0, 0, 0]).toString("base64");

/** Drive as far as making a file goes, where a save waits for `held` if it is set, and a queue that counts attempts. */
function workspace() {
  const entries = new Map<string, { id: string; savedAt?: number; inTrash?: boolean }>(), copied: string[] = [], summaries = new Map<string, object>();
  const state = { attempts: 1, held: undefined as Promise<void> | undefined, reached: () => undefined as void, room: true };
  const documents = {
    entry: async (_workspace: string, id: string) => entries.get(id),
    find: async (_caller: unknown, id: string) => ({ id, kind: "upload", name: "Logo.png" }),
    allowed: async () => true,
    bytes: async () => ({ key: "bytes", size: 33 }),
    async checkPart() { if (!state.room) throw new WorkspaceError("invalid_input", "A part of a file holds at most 1 MB."); },
    async create(_caller: unknown, { id }: { id: string }) { entries.set(id, { id }); },
    putPart: async () => ({ name: "0".repeat(64) }),
    read: async (_caller: unknown, id: string) => ({ revision: entries.get(id)?.savedAt ?? 0 }),
    async save(_caller: unknown, id: string, _content: unknown, base: number) {
      const { held } = state;
      if (held) {
        state.held = undefined;
        state.reached();
        await held;
      }
      if ((entries.get(id)!.savedAt ?? 0) !== base) throw new WorkspaceError("conflict", "The file was saved since.");
      entries.set(id, { id, savedAt: base + 1 });
    },
    async trash(_caller: unknown, id: string) { entries.set(id, { ...entries.get(id)!, inTrash: true }); },
  };
  const files = {
    opened: async (_context: unknown, id: string) => ({ entry: { id, name: "Logo" }, revision: 1, source: { type: "image/png", width: 64, height: 32 }, transform: { turns: 0, angle: 0, frame: { cx: 32, cy: 16, width: 64, height: 32 } } }),
    read: async () => Buffer.from(data, "base64"), redraw: async () => undefined,
  };
  const disclosure = () => ({ summariesFor: async () => summaries, copyDisclosure: async (_workspace: string, _type: string, from: string, to: string) => { copied.push(from); summaries.set(to, {}); } });
  const [create] = pictureCapabilities({ files, documents, renderer: { configured: false }, events: undefined, tasks: { get: async () => ({ attempts: state.attempts }) }, disclosure } as unknown as PicturesOptions);
  const context = { workspace: "default", actor: { kind: "user", id: "ada" }, taskId: "task" } as unknown as ExecutionContext;
  const run = async (signal = new AbortController().signal, input: Record<string, unknown> = { data }) => create.run(input, context, signal);
  return { state, entries, copied, summaries, run };
}

test("an image file that could not be filled goes to the trash", async () => {
  const { state, entries, run } = workspace();
  state.held = Promise.reject(new Error("The database is away."));
  await assert.rejects(run(), /database/);
  assert.deepEqual([...entries.values()].map(({ inTrash }) => inTrash), [true]);
});

test("an attempt that ends late leaves the file another attempt has filled or will fill", async () => {
  const late = async (meanwhile: (space: ReturnType<typeof workspace>, lost: AbortController) => Promise<unknown>) => {
    const space = workspace(), lost = new AbortController();
    let release = (_error?: Error) => undefined as void;
    const reached = new Promise<void>((resolve) => { space.state.reached = resolve; });
    space.state.held = new Promise<void>((resolve, reject) => { release = (error) => error ? reject(error) : resolve(); });
    const first = assert.rejects(space.run(lost.signal));
    await reached;
    release(await meanwhile(space, lost) as Error | undefined);
    await first;
    return [...space.entries.values()];
  };
  // The other one is done, and this one hears nothing of it but the refusal of its own save.
  assert.deepEqual((await late(async ({ run }) => { await run(); })).map(({ savedAt, inTrash }) => [savedAt, inTrash]), [[1, undefined]]);
  // It has begun, or the queue has taken the work back and it is yet to begin.
  const away = new Error("The database is away.");
  assert.deepEqual((await late(async ({ state }) => { state.attempts = 2; return away; })).map(({ inTrash }) => inTrash), [undefined]);
  assert.deepEqual((await late(async (_space, lost) => { lost.abort(new Error("lost")); return away; })).map(({ inTrash }) => inTrash), [undefined]);
  // Someone who cancelled it wants no file.
  assert.deepEqual((await late(async (_space, lost) => { lost.abort(new Error("cancelled")); return away; })).map(({ inTrash }) => inTrash), [true]);
});

test("a picture that may not be a part of a file is refused before there is a file", async () => {
  const { state, entries, run } = workspace();
  state.room = false;
  await assert.rejects(run(), /at most 1 MB/);
  assert.equal(entries.size, 0);
});

test("what an upload says of its origin is passed on once, by a task that was cut off before it did so too", async () => {
  const { entries, copied, summaries, run } = workspace();
  await run(undefined, { file: "upload" });
  const [made] = entries.keys();
  assert.deepEqual([copied, made !== undefined], [["upload"], true]);
  await run(undefined, { file: "upload" });
  assert.deepEqual([copied, entries.size], [["upload"], 1]);
  // As if the task had ended between the save and this.
  summaries.clear();
  await run(undefined, { file: "upload" });
  assert.deepEqual([copied, entries.size], [["upload", "upload"], 1]);
});
