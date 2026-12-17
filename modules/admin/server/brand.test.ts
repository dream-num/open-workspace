import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { brandKeys } from "@open-workspace/server-core/config/brand";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { organizationSettings } from "@open-workspace/server-core/config/platform";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { BRAND_AREA, BRAND_IMAGES, brandService, imageFacts, type Brand, type BrandSettings } from "./brand.ts";
import { adminCapabilities } from "./index.ts";

/** A picture made here, of one invented color: a real PNG, so that what is kept is what a browser would draw. */
function png(width: number, height: number, [red, green, blue]: [number, number, number] = [11, 92, 74]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

function workspace(variables: Record<string, string> = {}) {
  const repository = memoryConfig();
  const configuration = createConfiguration({ definitions: organizationSettings, deployment: loadDeployment(organizationSettings, variables), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const published: { workspace: string; actor: string; type: string; data: unknown }[] = [];
  const events = { publish: async (context: ExecutionContext, type: string, data: unknown) => { published.push({ workspace: context.workspace, actor: context.actor.id, type, data }); return {}; } } as unknown as Events;
  const blobs = memoryBlobStores().area(BRAND_AREA);
  // The store dates what it keeps by the machine's clock, so the test's clock starts there and is moved on by hand.
  const clock = { now: Date.now() };
  const brand = brandService({ configuration, events, blobs, now: () => clock.now });
  const all = [...brand.capabilities, ...adminCapabilities(configuration)];
  const run = <T,>(id: string, input: object, context: ExecutionContext) => Promise.resolve().then(() => all.find((capability) => capability.definition.id === id)!.run(input as never, context)) as Promise<T>;
  const keys = async () => { const found: string[] = []; for await (const { key } of blobs.list()) found.push(key); return found; };
  return { run, published, blobs, keys, clock, configuration };
}
const as = (role: WorkspaceRole | undefined, organization = "northstar", id = "ada"): ExecutionContext => ({
  workspace: organization, ...(role ? { role } : {}), actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r",
});
const refused = (code: string, reason?: RegExp) => (error: { code: string; message: string }) => {
  assert.equal(error.code, code);
  if (reason) assert.match(error.message, reason);
  return true;
};

test("an image is told by its bytes: its kind and its size, whatever it is called", () => {
  assert.deepEqual(imageFacts(png(320, 132)), { extension: "png", width: 320, height: 132 });
  const gif = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([0x40, 0x01, 0x84, 0x00, 0, 0, 0])]);
  assert.deepEqual(imageFacts(gif), { extension: "gif", width: 320, height: 132 });
  // A JPEG names its size in its frame header, after an application segment.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x84, 0x01, 0x40, 0x03, 0x01, 0x11, 0x00]);
  assert.deepEqual(imageFacts(jpeg), { extension: "jpg", width: 320, height: 132 });
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "latin1"); webp.write("WEBPVP8X", 8, "latin1"); webp.writeUIntLE(319, 24, 3); webp.writeUIntLE(131, 27, 3);
  assert.deepEqual(imageFacts(webp), { extension: "webp", width: 320, height: 132 });
  assert.equal(imageFacts(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), undefined);
  assert.equal(imageFacts(Buffer.from("<html><script>alert(1)</script></html>")), undefined);
  assert.equal(imageFacts(Buffer.alloc(0)), undefined);
});

test("EXT-10: administrators change the brand together, from the versions they read, and everyone reads what is in effect", async () => {
  const { run, published } = workspace({ WORKSPACE_BRAND_NAME: "Harbor Works" });
  // Before anything is set, the deployment's name and the interface's own look.
  assert.deepEqual(await run<Brand>("admin.brand.get", {}, as("member")),
    { name: "Harbor Works", logo: null, mark: null, color: null, ramp: null, font: "default", shape: "default", sound: "crystal", navigation: [] });
  const before = await run<BrandSettings>("admin.brand.settings.get", {}, as("admin"));
  assert.deepEqual(before.parts.name, { value: "Harbor Works", source: "environment", own: null, version: 0 });
  assert.deepEqual(before.limits, { imageKilobytes: 10, imageWidth: 320, imageHeight: 132, links: 12, linkLabel: 40, name: 200 });

  const navigation = [{ label: "Intranet", href: "https://intranet.northstar.example/" }, { label: "Shared files", href: "#/files" }];
  const after = await run<BrandSettings>("admin.brand.update", { expectedWorkspace: "northstar", changes: {
    name: { value: "Northstar Freight", expectedVersion: 0 }, color: { value: "#0B5C4A", expectedVersion: 0 },
    font: { value: "serif", expectedVersion: 0 }, shape: { value: "square", expectedVersion: 0 },
    sound: { value: "marimba", expectedVersion: 0 }, navigation: { value: navigation, expectedVersion: 0 },
  } }, as("admin"));
  assert.equal(after.parts.name.version, 1);
  assert.deepEqual(after.parts.navigation.own, navigation);
  const brand = await run<Brand>("admin.brand.get", {}, as("guest"));
  assert.deepEqual({ ...brand, ramp: undefined }, { name: "Northstar Freight", logo: null, mark: null, color: "#0b5c4a", ramp: undefined, font: "serif", shape: "square", sound: "marimba", navigation });
  assert.equal(brand.ramp?.[600], "#0b5c4a");
  assert.deepEqual(after.brand, brand);
  // One change, one event, in the organization it was made in.
  assert.deepEqual(published, [{ workspace: "northstar", actor: "ada", type: "admin.brand.changed",
    data: { parts: ["name", "color", "font", "shape", "sound", "navigation"], versions: { name: 1, color: 1, font: 1, shape: 1, sound: 1, navigation: 1 } } }]);
  // Another organization keeps the deployment's.
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member", "elsewhere"))).name, "Harbor Works");

  // All or none: a part read at an old version keeps the others from being saved.
  await assert.rejects(run("admin.brand.update", { changes: { shape: { value: "soft", expectedVersion: 1 }, name: { value: "Late", expectedVersion: 0 } } }, as("owner")), refused("conflict"));
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member"))).shape, "square");
  await assert.rejects(run("admin.brand.update", { changes: { color: { value: "#ffcc00", expectedVersion: 1 }, shape: { value: "soft", expectedVersion: 1 } } }, as("owner")),
    refused("invalid_input", /measures 1\.\d\d to 1, and text needs 4\.5 to 1/));
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member"))).shape, "square");
  assert.equal(published.length, 1);

  // A part given up inherits again; the generic setting capability changes the same setting and tells the same event.
  await run("admin.brand.update", { changes: { name: { value: null, expectedVersion: 1 } } }, as("owner"));
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member"))).name, "Harbor Works");
  await run("admin.setting.change", { key: brandKeys.shape, value: "soft", expectedVersion: 1 }, as("admin"));
  assert.deepEqual(published.at(-1)?.data, { parts: ["shape"], versions: { shape: 2 } });

  // Nobody but the organization's administrators changes it, and a change made for another organization is refused.
  for (const role of ["member", "guest", undefined] as const) {
    await assert.rejects(run("admin.brand.update", { changes: { name: { value: "Mine", expectedVersion: 2 } } }, as(role)), refused("forbidden"));
    await assert.rejects(run("admin.brand.settings.get", {}, as(role)), refused("forbidden"));
  }
  await assert.rejects(run("admin.brand.update", { expectedWorkspace: "elsewhere", changes: { name: { value: "Mine", expectedVersion: 2 } } }, as("admin")), refused("conflict"));
});

test("a color is measured before it is saved, and the measure says what would make it readable", async () => {
  const { run } = workspace();
  const green = await run<{ readable: boolean; onTint: number; underWhite: number; needed: number; nearest?: string; ramp: Record<string, string> }>("admin.brand.color.check", { color: "#0B5C4A" }, as("member"));
  assert.equal(green.readable, true);
  assert.equal(green.needed, 4.5);
  assert.equal(green.nearest, undefined);
  assert.equal(green.ramp[600], "#0b5c4a");
  const yellow = await run<typeof green>("admin.brand.color.check", { color: "#ffcc00" }, as("member"));
  assert.equal(yellow.readable, false);
  assert.ok(yellow.onTint < 1.5);
  assert.match(yellow.nearest ?? "", /^#[0-9a-f]{6}$/);
  assert.equal((await run<typeof green>("admin.brand.color.check", { color: yellow.nearest }, as("member"))).readable, true);
  await assert.rejects(run("admin.brand.color.check", { color: "yellow" }, as("member")), refused("invalid_input"));
});

test("a logo is checked, kept for its organization alone, referred to by its setting, and removed when nothing refers to it", async () => {
  const { run, published, keys, clock, configuration } = workspace();
  const logo = png(160, 48);
  const set = (input: object, context = as("admin")) => run<BrandSettings>("admin.brand.image.set", input, context);
  const saved = await set({ slot: "logo", content: logo.toString("base64"), expectedVersion: 0 });
  const reference = String(saved.parts.logo.own);
  assert.match(reference, /^[0-9a-f]{64}\.png$/);
  assert.deepEqual(saved.brand.logo, { url: `${BRAND_IMAGES}/${reference}`, type: "image/png" });
  assert.deepEqual(published.at(-1)?.data, { parts: ["logo"], versions: { logo: 1 } });
  assert.equal((await keys()).length, 1);
  assert.ok((await keys())[0].endsWith(`-${reference}`));

  // What is refused, each with its reason, and nothing of it kept.
  const refuse = (input: object, reason: RegExp, context = as("admin")) => assert.rejects(set({ slot: "logo", expectedVersion: 1, ...input }, context), refused("invalid_input", reason));
  await refuse({ content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64") }, /static SVG without scripts/);
  await refuse({ content: png(640, 48).toString("base64") }, /at most 320 by 132 pixels here, and this one is 640 by 48/);
  await refuse({ content: Buffer.concat([png(16, 16), Buffer.alloc(11 * 1024, 7)]).toString("base64") }, /at most 10 KB here, and this one is 12 KB/);
  await refuse({ content: Buffer.alloc(64 * 1024, 1).toString("base64") }, /at most 10 KB here, and this one is larger/);
  await refuse({ content: "not base64 !" }, /bytes in base64/);
  await assert.rejects(set({ slot: "logo", content: logo.toString("base64"), expectedVersion: 1 }, as("member")), refused("forbidden"));
  assert.equal((await keys()).length, 1);

  // A reference is to an image the organization itself has: another organization cannot take it by naming it.
  await assert.rejects(run("admin.setting.change", { key: brandKeys.logo, value: reference, expectedVersion: 0 }, as("admin", "elsewhere")), refused("invalid_input", /keeps no such image for this organization/));
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member", "elsewhere"))).logo, null);
  assert.equal(await configuration.value(brandKeys.logo, { organization: "elsewhere" }), undefined);

  // A second picture takes the logo's place, the mark is set beside it, and the first picture goes once it is old enough.
  const mark = png(48, 48, [122, 31, 162]);
  await set({ slot: "mark", content: mark.toString("base64"), expectedVersion: 0 });
  const replaced = await set({ slot: "logo", content: png(200, 60).toString("base64"), expectedVersion: 1 });
  assert.notEqual(replaced.parts.logo.own, reference);
  assert.equal((await keys()).length, 3, "the picture just replaced is still kept while a change that refers to it could be on its way");
  clock.now += 120_000;
  // Removing the logo leaves the mark, and sweeps what nothing refers to.
  const removed = await run<BrandSettings>("admin.brand.update", { changes: { logo: { expectedVersion: 2 } } }, as("admin"));
  assert.equal(removed.brand.logo, null);
  assert.equal(removed.brand.mark?.type, "image/png");
  assert.deepEqual(await keys(), [(await keys()).find((key) => key.endsWith(String(removed.parts.mark.own)))]);
  // A version read before someone else's change is refused, and the picture sent with it is not left behind for good.
  await assert.rejects(set({ slot: "mark", content: png(40, 40).toString("base64"), expectedVersion: 0 }), refused("conflict"));
  assert.equal((await run<Brand>("admin.brand.get", {}, as("member"))).mark?.url, removed.brand.mark?.url);
});

test("static SVG is fitted to the brand limits, with only the rendered PNG kept across slots", async () => {
  const { run, keys, clock } = workspace();
  const set = (slot: string, body: string) => run<BrandSettings>("admin.brand.image.set", {
    slot, expectedVersion: 0, content: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1081 1081">${body}</svg>`).toString("base64"),
  }, as("admin"));
  const drawing = '<path fill="white" d="M0 0h500v1081H0z"/>';
  for (const extra of ['<image href="https://outside.example/file"/>', '<script/>', '<foreignObject/>', '<use href="#part"/>']) {
    await assert.rejects(set("signInLogo", drawing + extra), refused("invalid_input", /static SVG/));
  }
  assert.deepEqual(await keys(), []);
  const first = await set("signInLogoDark", drawing);
  assert.equal(first.brand.signInLogoDark?.type, "image/png");
  const second = await set("markDark", drawing);
  assert.deepEqual(second.brand.markDark, first.brand.signInLogoDark);
  assert.equal((await keys()).length, 1);
  clock.now += 120_000;
  const clear = (slot: string) => run("admin.brand.update", { changes: { [slot]: { expectedVersion: 1 } } }, as("admin"));
  await clear("markDark");
  assert.equal((await keys()).length, 1);
  await clear("signInLogoDark");
  assert.deepEqual(await keys(), []);
});
