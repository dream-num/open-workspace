import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { decodePngRgba } from "@open-workspace/server-core/ai-disclosure";
import { png, renderer, workspace } from "./media-testing.ts";
import { turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * What a model does to an image file (modules/media, P1.4), over HTTP and MCP on both databases. The model is the
 * stand-in of tests/support, which keeps the picture and the mask it was sent, and the renderer one that keeps its
 * orders; no real provider is called. What the real renderer makes of those orders is checked beside it
 * (services/covers/pictures.test.ts), and the two together in a browser (tests/image-changes.spec.ts).
 */

const BACKGROUND = "media.image.background.remove", EDIT = "media.image.edit", TEXT = "media.image.text.set";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (...responses: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", body: JSON.stringify({ model: "gpt-image-1", responses }) });
interface Asked { path: string; prompt: string; size: string; background: string; image: string; mask?: string }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/images/edits");
const sizeOf = (bytes: Buffer) => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];

/** A workspace with the renderer's stand-in, whose administrator connected a model that draws and turned on nothing yet. */
async function studio(context: TestContext, engine: "sqlite" | "postgres") {
  const service = await renderer(context);
  const space = await workspace(context, engine, { WORKSPACE_COVERS_URL: service.address, WORKSPACE_MODULES: "admin,organization,authorization,files,drive,models,media" });
  const { app, run } = space;
  await app.database.accounts.addAdministrator("boss@example.com", Date.now());
  const boss = await app.person("boss", "admin");
  await app.database.accounts.claimAdministrator("boss@example.com", "boss");
  const ada = await app.person("ada", "member");
  const admin = (id: string, input: object) => app.capability(id, input, boss);
  const made = await admin("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: "stub-key-for-tests" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal((await admin("models.connection.test", { id: made.body.id })).body.ok, true);
  assert.equal((await admin("models.default.set", { kind: "image", model: { connection: made.body.id, model: "gpt-image-1" } })).status, 200);
  const turnOn = async (...features: string[]) => assert.deepEqual(await turnOnWithDefaults(admin, features), features);
  const offered = async (id: string, who: Headers = ada) => ((await app.call("GET", routes.capabilities, undefined, who)).body as { id: string; availability: { state: string } }[]).find((entry) => entry.id === id)?.availability.state;
  /** An image file of the middle 600 by 400 of a picture of 800 by 600. */
  const picture = async (who: Headers = ada, name = "Mug") => {
    const file = await run("media.image.create", { data: png(800, 600).toString("base64"), name }, who);
    assert.equal(file.state, "done", JSON.stringify(file));
    const framed = await app.capability("media.image.transform", { id: file.output.id, frame: { cx: 400, cy: 300, width: 600, height: 400 } }, who);
    assert.equal(framed.status, 200, JSON.stringify(framed.body));
    return framed.body;
  };
  const part = async (id: string, name: string, who: Headers = ada) => Buffer.from((await app.capability("drive.file.part.get", { id, name }, who)).body.data, "base64");
  const asMade = async (id: string) => (await app.call("GET", routes.file(id), undefined, ada)).body.aiDisclosure;
  return { ...space, service, boss, ada, admin, turnOn, offered, picture, part, asMade };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a background is removed where an administrator turned that on: the picture as shown goes out, the new one comes in marked, and the old one stays (P1.4-1)`, async (context) => {
    const { app, service, run, ended, ada, turnOn, offered, picture, part, told, admin, bytes: download } = await studio(context, engine);
    const program = await app.app("Picture tools", ada);
    const tool = async (id: string, input: object) => {
      const { result } = (await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, program.headers)).body;
      assert.ok(!result.isError, JSON.stringify(result));
      return ended((result.structuredContent ?? JSON.parse(result.content[0].text)).id, ada);
    };
    const before = await picture();
    const { id } = before;

    // Nothing is offered, and nothing is sent, until the feature is on.
    assert.equal(await offered(BACKGROUND), "not_enabled");
    assert.equal((await app.capability(BACKGROUND, { id }, ada)).body.code, "not_enabled");
    await turnOn("media.backgroundRemoval");
    assert.equal(await offered(BACKGROUND), "ready");

    const first = await run(BACKGROUND, { id, subject: "the red\nmug", base: before.revision }, ada);
    assert.equal(first.state, "done", JSON.stringify(first));
    const { output } = first;
    // The stand-in answers 24 by 16 for a canvas of 1536 by 1024, which is the very shape of the result.
    assert.deepEqual([output.source.type, output.output, output.transform.turns, output.transform.angle], ["image/png", { width: 24, height: 16 }, 0, 0]);
    assert.deepEqual(output.original, before.source);
    const [sent] = await asked();
    assert.match(sent.prompt, /keep only this of it: the red mug/);
    assert.deepEqual([sent.size, sent.background, sent.mask], ["1536x1024", "transparent", undefined]);
    assert.deepEqual(sizeOf(Buffer.from(sent.image, "base64")), [1536, 1024]);
    const [drawn, kept] = service.orders.filter(({ order }) => order.type === "image/png");
    assert.deepEqual([drawn.order.transform, drawn.order.canvas], [before.transform, { width: 1536, height: 1024 }], "only what the frame shows is drawn for the model");
    assert.deepEqual([kept.order.source, kept.order.transform.frame, kept.order.over.length, kept.order.over[0].to], [{ width: 24, height: 16 }, { cx: 12, cy: 8, width: 24, height: 16 }, 1, { x: 0, y: 0, width: 24, height: 16 }]);

    // The new picture says it was made with AI, in itself and in the file's record, and lists say so.
    const bytes = await part(id, output.source.part);
    assert.ok(bytes.includes("caBX") && bytes.includes("AIGC"), "the picture carries its provenance");
    const listed = (await app.call("GET", routes.files, undefined, ada)).body.find((file: { id: string }) => file.id === id);
    assert.equal(listed.aiDisclosure?.containsAiGenerated, true, JSON.stringify(listed));
    assert.deepEqual(await told("media.image.edited"), [{ id, change: "background", part: false }]);

    // So does what is exported of it, whose bytes the renderer draws anew.
    const exported = await run("media.image.export", { id }, ada);
    assert.equal(exported.state, "done", JSON.stringify(exported));
    const out = await download(exported.output.id, ada);
    assert.ok(out.includes("caBX") && out.includes("AIGC"), "an export passes the provenance on");

    // Over MCP the same, of the picture as it is now; the one that arrived is still named, and resetting returns to it.
    const again = await tool(BACKGROUND, { id });
    assert.equal(again.state, "done", JSON.stringify(again));
    assert.deepEqual(again.output.original, before.source);
    assert.notEqual(again.output.source.part, output.source.part === before.source.part);
    const reset = await app.capability("media.image.reset", { id }, ada);
    assert.deepEqual([reset.body.source, reset.body.original, reset.body.output], [before.source, undefined, { width: 800, height: 600 }]);
    assert.deepEqual(await part(id, before.source.part), png(800, 600));

    // Usage names the use and the person, and no word of what was asked.
    const usage = (await admin("models.usage.list", { use: "media.background" })).body;
    assert.deepEqual(usage.map((entry: { operation: string; outcome: string }) => [entry.operation, entry.outcome]), [["draw", "done"], ["draw", "done"]]);
    assert.doesNotMatch(JSON.stringify([usage, await told("media.image.edited")]), /mug/);
  });

  test(`${engine}: whoever may not take a picture out sends it to no model, and a file saved since is left alone (P1.4-2)`, async (context) => {
    const { app, run, ended, ada, admin, turnOn, picture } = await studio(context, engine);
    await turnOn("media.backgroundRemoval");
    const grace = await app.person("grace", "member");
    const failed = async (input: object, who: Headers) => {
      const answer = await app.capability(BACKGROUND, input, who);
      if (answer.status !== 200) return answer.body;
      const task = await ended(answer.body.id, who);
      assert.equal(task.state, "failed", JSON.stringify(task));
      return task.error;
    };
    const { id, revision } = await picture();
    assert.equal((await failed({ id }, grace)).code, "not_found");
    assert.equal((await app.capability("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await failed({ id }, grace)).code, "forbidden");
    assert.equal((await failed({ id, base: revision - 1 }, ada)).code, "conflict");

    // A label that keeps a file from being downloaded keeps it from a model too, for its owner as well.
    const label = await admin("drive.label.definition.create", { name: "Confidential", rules: { noDownload: true } });
    assert.equal(label.status, 200, JSON.stringify(label.body));
    assert.equal((await app.capability("drive.file.label.set", { id, labelId: label.body.id }, ada)).status, 200);
    assert.equal((await failed({ id }, ada)).code, "forbidden");
    assert.equal((await asked()).length, 0);

    // Kept on the organization's own servers: the stand-in's connection is not marked as one.
    const other = await picture(ada, "Other");
    assert.equal((await admin("admin.setting.change", { key: "models.policy.privateData", value: ["documents"], expectedVersion: 0 })).status, 200);
    assert.match((await failed({ id: other.id }, ada)).message, /on its own servers/);
    assert.equal((await admin("admin.setting.change", { key: "models.policy.privateData", value: [], expectedVersion: 1 })).status, 200);

    // Saved by someone while the model works: the save stands, and the model's picture is not kept.
    await script({ delayMs: 1500 });
    const started = await app.capability(BACKGROUND, { id: other.id }, ada);
    for (const deadline = Date.now() + 15_000; !(await asked()).length; await wait(30)) assert.ok(Date.now() < deadline);
    const moved = await app.capability("media.image.transform", { id: other.id, ratio: 1 }, ada);
    assert.equal((await ended(started.body.id, ada)).error.code, "conflict");
    assert.deepEqual((await app.capability("media.image.get", { id: other.id }, ada)).body, moved.body);

    // Nothing left of the allowance ends the task at once, with the reason and when it starts again.
    assert.equal((await admin("admin.setting.change", { key: "models.allowance.imageGeneration", value: 0, expectedVersion: 0 })).status, 200);
    const spent = await failed({ id: other.id }, ada);
    assert.deepEqual([spent.code, spent.detail?.state], ["precondition_failed", "allowance"], JSON.stringify(spent));
    void run;
  });

  test(`${engine}: a change is cancelled while the model works, waits for a busy renderer without asking the model twice, and refuses an answer it cannot use (P1.4-3)`, async (context) => {
    const { app, service, run, ended, ada, turnOn, picture } = await studio(context, engine);
    await turnOn("media.backgroundRemoval");
    const { id, ...state } = await picture();
    const unchanged = async () => assert.deepEqual((await app.capability("media.image.get", { id }, ada)).body, { id, ...state });

    await script({ delayMs: 2000 });
    const started = await app.capability(BACKGROUND, { id }, ada);
    for (const deadline = Date.now() + 15_000; !(await asked()).length; await wait(30)) assert.ok(Date.now() < deadline);
    service.state.busy = 0;
    assert.equal((await app.capability("workspace.task.cancel", { id: started.body.id }, ada)).status, 200);
    assert.equal((await ended(started.body.id, ada)).state, "cancelled");
    await wait(2300);
    await unchanged();

    // An answer of another shape has the picture in no known place; one without anything see-through did not do it.
    await script({ size: [16, 16] });
    const square = await run(BACKGROUND, { id }, ada);
    assert.deepEqual([square.error.code, (await asked()).length], ["unsupported", 2]);
    await unchanged();

    // The renderer is busy once the answer is in hand: it is asked again, and the model is not.
    await script({ delayMs: 700 });
    const waiting = await app.capability(BACKGROUND, { id }, ada);
    for (const deadline = Date.now() + 15_000; (await asked()).length < 3; await wait(30)) assert.ok(Date.now() < deadline);
    service.state.busy = 2;
    const done = await ended(waiting.body.id, ada);
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal((await asked()).length, 3);
  });

  test(`${engine}: a part is changed as described and every pixel outside it is left to the picture it was taken from; without a part the whole is (P1.4-5)`, async (context) => {
    const { app, service, run, ended, ada, turnOn, offered, picture, told } = await studio(context, engine);
    await turnOn("media.imageEditing");
    assert.deepEqual([await offered(EDIT), await offered(BACKGROUND)], ["ready", "not_enabled"], "each feature is turned on alone");
    const before = await picture(), { id } = before, area = { x: 100, y: 100, width: 200, height: 100 };

    const large = await run("media.image.create", { data: png(4100, 200).toString("base64"), name: "Wide panorama" }, ada);
    assert.equal(large.state, "done", JSON.stringify(large));
    const tooLarge = await run(EDIT, { id: large.output.id, prompt: "a cloud", area: { x: 10, y: 10, width: 50, height: 40 } }, ada);
    assert.equal(tooLarge.error?.code, "invalid_input", JSON.stringify(tooLarge));
    assert.equal((await asked()).length, 0);
    assert.deepEqual((await app.capability("media.image.get", { id: large.output.id }, ada)).body.output, { width: 4100, height: 200 });

    const part = await run(EDIT, { id, prompt: "a blue\nband", area, base: before.revision }, ada);
    assert.equal(part.state, "done", JSON.stringify(part));
    const [sent] = await asked(), mask = decodePngRgba(Buffer.from(sent.mask!, "base64"))!;
    assert.match(sent.prompt, /only the part .* the mask leaves open.*: a blue band$/);
    // The part goes out with room around it, 450 by 300 of the result, which fills the canvas at 1024 for 300.
    const scale = 1024 / 300, clear = (x: number, y: number) => mask.rgba[(y * mask.width + x) * 4 + 3] === 0;
    assert.deepEqual([mask.width, mask.height, sent.size], [1536, 1024, "1536x1024"]);
    assert.deepEqual([[101, 101], [299, 199], [98, 150], [302, 150], [200, 98], [200, 202]].map(([x, y]) => clear(Math.round(x * scale), Math.round(y * scale))), [true, true, false, false, false, false]);
    const [drawn, laid] = service.orders.filter(({ order }) => order.type === "image/png");
    assert.deepEqual(drawn.order.transform, { turns: 0, angle: 0, frame: { cx: 325, cy: 250, width: 450, height: 300 } });
    const [patch] = laid.order.over;
    assert.deepEqual([laid.order.source, laid.order.transform, patch.to, patch.replaces], [{ width: 800, height: 600 }, before.transform, area, true]);
    assert.ok(patch.soft > 0 && Math.abs(patch.from.x - 100 * 24 / 450) < 0.01 && Math.abs(patch.from.width - 200 * 24 / 450) < 0.01, JSON.stringify(patch));
    assert.deepEqual([part.output.output, part.output.original], [{ width: 600, height: 400 }, before.source], "the picture keeps its size");

    // The whole, over MCP: no mask, and the picture comes at the size the model draws.
    const program = await app.app("Picture tools", ada);
    const { result } = (await app.mcp("tools/call", { name: "media_image_edit", arguments: { id, prompt: "evening light" } }, program.headers)).body;
    assert.ok(!result.isError, JSON.stringify(result));
    const all = await ended((result.structuredContent ?? JSON.parse(result.content[0].text)).id, ada);
    assert.equal(all.state, "done", JSON.stringify(all));
    assert.deepEqual([(await asked())[1].mask, all.output.output, all.output.original], [undefined, { width: 24, height: 16 }, before.source]);
    // An event's id is made from its task, so the two come in no order of time.
    assert.deepEqual((await told("media.image.edited")).sort((one, other) => Number(other.part) - Number(one.part)), [{ id, change: "prompt", part: true }, { id, change: "prompt", part: false }]);

    // A part beyond the picture, one too small to hold anything and a change of no words are refused before anything is sent.
    for (const input of [{ prompt: "x", area: { ...area, x: 590 } }, { prompt: "x", area: { ...area, width: 4 } }, { prompt: " \n " }]) {
      const refused = await app.capability(EDIT, { id, ...input }, ada);
      assert.equal(refused.status === 200 ? (await ended(refused.body.id, ada)).error.code : refused.body.code, "invalid_input", JSON.stringify(input));
    }
    assert.equal((await asked()).length, 2);
  });

  test(`${engine}: text in a picture is replaced, removed and added, in a part or anywhere (P1.4-6)`, async (context) => {
    const { app, run, ada, turnOn, picture, told } = await studio(context, engine);
    await turnOn("media.imageEditing");
    const { id } = await picture();
    const asks = [
      [{ find: "SALE", text: 'OPEN "now"' }, /Replace the text "SALE" with "OPEN 'now'"/],
      [{ find: "SALE", text: "" }, /^Remove the text "SALE" and fill its place/],
      [{ text: "", area: { x: 0, y: 0, width: 100, height: 100 } }, /^Remove the text in the part the mask leaves open/],
      [{ text: "Hello" }, /^Write "Hello" where it suits the picture/],
    ] as const;
    for (const [input, says] of asks) {
      // Each is asked of the picture as it was: the stand-in's answers are too small to name a part of.
      const reset = await app.capability("media.image.reset", { id }, ada);
      assert.equal(reset.status, 200);
      const done = await run(TEXT, { id, ...input }, ada);
      assert.equal(done.state, "done", JSON.stringify(done));
      assert.match((await asked()).at(-1)!.prompt, says);
    }
    const nothing = await app.capability(TEXT, { id, text: " " }, ada);
    assert.equal(nothing.status === 200 ? (await run(TEXT, { id, text: " " }, ada)).error.code : nothing.body.code, "invalid_input");
    assert.deepEqual((await told("media.image.edited")).map((entry) => `${entry.change} ${entry.part ? "in a part" : "anywhere"}`).sort(), ["text anywhere", "text anywhere", "text anywhere", "text in a part"]);
  });

  test(`${engine}: without a model or without the renderer there is no such capability for anyone (P1.4-4)`, async (context) => {
    const MODULES = "admin,organization,authorization,files,drive,models,media";
    const service = await renderer(context);
    const { app } = await workspace(context, engine, { WORKSPACE_MODULES: MODULES, WORKSPACE_COVERS_URL: service.address });
    const ada = await app.person("ada", "member");
    const program = await app.app("Picture tools", ada);
    const listed = (await app.call("GET", routes.capabilities, undefined, ada)).body as { id: string; availability: { state: string } }[];
    assert.ok(["not_configured", "not_enabled"].includes(listed.find((entry) => entry.id === BACKGROUND)!.availability.state));
    const names: string[] = [];
    for (let cursor: string | undefined; ;) {
      const page = (await app.mcp("tools/list", cursor ? { cursor } : {}, program.headers)).body.result;
      names.push(...page.tools.map((tool: { name: string }) => tool.name));
      if (!(cursor = page.nextCursor)) break;
    }
    assert.ok(names.includes("media_image_export"), names.filter((name) => name.startsWith("media")).join());
    assert.ok(!names.includes("media_image_background_remove") && !names.includes("media_image_edit"));
  });
}
