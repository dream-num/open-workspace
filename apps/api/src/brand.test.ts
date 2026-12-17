import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

/*
 * The brand example of EXT-10 (U4): a company makes the workspace its own by configuration alone. Its administrators
 * set its name, logo, color, font, corner shape and navigation links; everyone in the organization gets them, and
 * nobody outside it; what cannot be read or could run is refused. Over HTTP and MCP, on both databases.
 */

/** A real PNG of one color, made here: no company's mark is test data. */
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

interface Brand { name: string | null; logo: { url: string; type: string } | null; mark: unknown; color: string | null; ramp: Record<string, string> | null; font: string; shape: string; sound: string; navigation: { label: string; href: string }[] }
interface Settings { brand: Brand; parts: Record<string, { value: unknown; source: string; own: unknown; version: number; changedBy?: string }>; limits: Record<string, number> }

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a company changes its brand and navigation by configuration, over HTTP and MCP (EXT-10)`, async (t) => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) t.after(() => postgres.stop());
  const { server, capability, mcp, person, organization, app, database } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization", WORKSPACE_DATABASE: engine,
    WORKSPACE_BRAND_NAME: "Harbor Works", ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  });
  await organization("harbor", "Harbor");
  const ada = await person("ada", "owner");
  const lee = await person("lee", "member");
  const noor = await person("noor", "admin", "harbor");
  const tool = async (name: string, args: object, headers: Record<string, string>) => (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; content: { text: string }[] };

  // Before anything is set: the deployment's name, the interface's own look, for everyone in the organization.
  const plain = { name: "Harbor Works", logo: null, mark: null, color: null, ramp: null, font: "default", shape: "default", sound: "crystal", navigation: [] };
  assert.deepEqual((await capability("admin.brand.get", {}, lee)).body, plain);
  assert.equal((await capability("admin.brand.get", {}, {})).status, 401);

  // An administrator reads the parts with their versions and changes several together.
  const before = (await capability("admin.brand.settings.get", {}, ada)).body as Settings;
  assert.deepEqual(before.parts.name, { value: "Harbor Works", source: "environment", own: null, version: 0 });
  assert.equal((await capability("admin.brand.settings.get", {}, lee)).status, 403);
  const navigation = [{ label: "Intranet", href: "https://intranet.northstar.example/" }, { label: "Shared files", href: "#/files" }];
  const changes = {
    name: { value: "Northstar Freight", expectedVersion: 0 }, color: { value: "#0b5c4a", expectedVersion: 0 }, font: { value: "serif", expectedVersion: 0 },
    shape: { value: "square", expectedVersion: 0 }, navigation: { value: navigation, expectedVersion: 0 },
  };
  assert.equal((await capability("admin.brand.update", { changes }, lee)).status, 403);
  const updated = await capability("admin.brand.update", { changes, expectedWorkspace: "default" }, ada);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const { changedAt, ...color } = (updated.body as { parts: { color: Settings["parts"][string] & { changedAt?: number } } }).parts.color;
  assert.deepEqual(color, { value: "#0b5c4a", source: "organization", own: "#0b5c4a", version: 1, changedBy: "ada" });
  assert.equal(typeof changedAt, "number");

  // The logo: a picture made here, kept by the workspace and served from its own address as an image and nothing else.
  const logo = png(160, 48);
  const withLogo = await capability("admin.brand.image.set", { slot: "logo", content: logo.toString("base64"), expectedVersion: 0 }, ada);
  assert.equal(withLogo.status, 200, JSON.stringify(withLogo.body));
  const brand = (await capability("admin.brand.get", {}, lee)).body as Brand;
  assert.deepEqual({ ...brand, ramp: null, logo: null }, { ...plain, name: "Northstar Freight", color: "#0b5c4a", font: "serif", shape: "square", navigation });
  assert.equal(brand.ramp?.["600"], "#0b5c4a");
  assert.match(brand.logo?.url ?? "", /^\/workspace-api\/brand\/images\/[0-9a-f]{64}\.png$/);
  const picture = (headers: Record<string, string>, url = brand.logo!.url) => server.app.inject({ method: "GET", url, headers: { host: "127.0.0.1:4999", ...headers } });
  const served = await picture(lee);
  assert.equal(served.statusCode, 200);
  assert.deepEqual(served.rawPayload, logo);
  assert.equal(served.headers["content-type"], "image/png");
  assert.equal(served.headers["x-content-type-options"], "nosniff");
  assert.equal(served.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal(served.headers["cross-origin-resource-policy"], "same-origin");
  assert.match(String(served.headers["cache-control"]), /^private, .*immutable$/);
  // Nobody who is not signed in to the organization is handed it, by its address or by its name.
  assert.equal((await picture({})).statusCode, 401);
  assert.equal((await picture(noor)).statusCode, 404);
  assert.equal((await picture(lee, brand.logo!.url.replace(".png", ".svg"))).statusCode, 400);
  const reference = brand.logo!.url.split("/").at(-1)!;
  const taken = await capability("admin.setting.change", { key: "workspace.brand.logo", value: reference, expectedVersion: 0 }, noor);
  assert.equal(taken.status, 400);
  assert.match(taken.body.message, /keeps no such image for this organization/);
  // The other organization keeps the deployment's brand.
  assert.deepEqual((await capability("admin.brand.get", {}, noor)).body, plain);

  // What cannot be read, or could run, is refused with its reason and changes nothing.
  const yellow = await capability("admin.brand.update", { changes: { color: { value: "#ffcc00", expectedVersion: 1 }, shape: { value: "soft", expectedVersion: 1 } } }, ada);
  assert.equal(yellow.status, 400);
  assert.match(yellow.body.message, /The brand color #ffcc00 cannot be read as text on its own light tint #[0-9a-f]{6}: it measures 1\.\d\d to 1, and text needs 4\.5 to 1 \(WCAG 2\.2, 1\.4\.3\)\. The nearest shade of it that can be read is #[0-9a-f]{6}\./);
  const generic = await capability("admin.setting.change", { key: "workspace.brand.color", value: "#ffcc00", expectedVersion: 1 }, ada);
  assert.equal(generic.status, 400);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>').toString("base64");
  const refusedSvg = await capability("admin.brand.image.set", { slot: "logo", content: svg, expectedVersion: 1 }, ada);
  assert.equal(refusedSvg.status, 400);
  assert.match(refusedSvg.body.message, /static SVG without scripts/);
  assert.equal((await capability("admin.brand.image.set", { slot: "mark", content: png(640, 640).toString("base64"), expectedVersion: 0 }, ada)).status, 400);
  assert.equal((await capability("admin.brand.update", { changes: { navigation: { value: [{ label: "Wiki", href: "javascript:alert(1)" }], expectedVersion: 1 } } }, ada)).status, 400);
  assert.equal((await capability("admin.brand.update", { changes: { name: { value: "Late", expectedVersion: 0 } } }, ada)).status, 409);
  assert.deepEqual((await capability("admin.brand.get", {}, lee)).body, brand);
  const measured = (await capability("admin.brand.color.check", { color: "#ffcc00" }, lee)).body;
  assert.equal(measured.readable, false);
  assert.match(measured.nearest, /^#[0-9a-f]{6}$/);

  // Over MCP: everyone's apps read the brand; changing it is administration, offered once the organization opens it.
  const reader = await app("Lee's assistant", lee, "read");
  assert.deepEqual(JSON.parse((await tool("admin_brand_get", {}, reader.headers)).content[0].text), brand);
  assert.equal(JSON.parse((await tool("admin_brand_color_check", { color: "#0b5c4a" }, reader.headers)).content[0].text).readable, true);
  const administrator = await app("Ada's administration client", ada, "read write administer");
  const soft = { changes: { shape: { value: "soft", expectedVersion: 1 }, sound: { value: "rhodes", expectedVersion: 0 } } };
  assert.equal((await tool("admin_brand_update", soft, administrator.headers)).isError, true);
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await tool("admin_brand_update", soft, reader.headers)).isError, true);
  const overMcp = await tool("admin_brand_update", soft, administrator.headers);
  assert.equal(overMcp.isError ?? false, false, overMcp.content[0].text);
  assert.equal((JSON.parse(overMcp.content[0].text) as Settings).brand.shape, "soft");
  assert.equal((JSON.parse(overMcp.content[0].text) as Settings).brand.sound, "rhodes");
  assert.equal(((await capability("admin.brand.get", {}, lee)).body as Brand).sound, "rhodes");
  const refusedOverMcp = await tool("admin_brand_update", { changes: { color: { value: "#ffcc00", expectedVersion: 1 } } }, administrator.headers);
  assert.equal(refusedOverMcp.isError, true);
  assert.match(refusedOverMcp.content[0].text, /measures 1\.\d\d to 1/);
  const mark = await tool("admin_brand_image_set", { slot: "mark", content: png(48, 48, [122, 31, 162]).toString("base64"), expectedVersion: 0 }, administrator.headers);
  assert.equal(mark.isError ?? false, false, mark.content[0].text);
  assert.equal((JSON.parse((await tool("admin_brand_get", {}, reader.headers)).content[0].text) as Brand).shape, "soft");
  // Removing the logo leaves the rest, and its address answers no more.
  assert.equal((await capability("admin.brand.update", { changes: { logo: { expectedVersion: 1 } } }, ada)).status, 200);
  assert.equal(((await capability("admin.brand.get", {}, lee)).body as Brand).logo, null);
  assert.notEqual(((await capability("admin.brand.get", {}, lee)).body as Brand).mark, null);

  // Each change is a declared event, kept with the change, and each command is in the audit log with who made it.
  const events = (await database.work.outbox.list({ workspace: "default", type: "admin.brand.changed", limit: 20 })).reverse();
  assert.deepEqual(events.map((event) => [event.actorid, (event.data as { parts: string[] }).parts]), [
    ["ada", ["name", "color", "font", "shape", "navigation"]], ["ada", ["logo"]], ["ada", ["shape", "sound"]], ["ada", ["mark"]], ["ada", ["logo"]],
  ]);
  assert.deepEqual((events[0].data as { versions: Record<string, number> }).versions, { name: 1, color: 1, font: 1, shape: 1, navigation: 1 });
  assert.deepEqual(await database.work.outbox.list({ workspace: "harbor", type: "admin.brand.changed", limit: 20 }), []);
  const audit = await database.work.audit.list({ workspace: "default", capability: "admin.brand.update", limit: 20 });
  assert.ok(audit.some((entry) => entry.actor.id === "ada" && entry.outcome === "done"));
  assert.ok(audit.some((entry) => entry.actor.id === "lee" && entry.outcome === "forbidden"));
  assert.ok(audit.some((entry) => entry.outcome === "invalid_input"));
  // The setting keeps its history, as every setting does.
  const history = (await capability("admin.setting.history", { key: "workspace.brand.shape" }, ada)).body as { value: string; version: number; changedBy: string }[];
  assert.deepEqual(history.map((entry) => [entry.version, entry.value, entry.changedBy]), [[2, "soft", "ada"], [1, "square", "ada"]]);
  // The brand's settings are listed with every other setting, each with its definition.
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; variable: string }[];
  assert.deepEqual(listed.filter((setting) => setting.key.startsWith("workspace.brand.")).map((setting) => setting.variable).sort(), [
    "WORKSPACE_BRAND_COLOR", "WORKSPACE_BRAND_FAVICON", "WORKSPACE_BRAND_FONT", "WORKSPACE_BRAND_IMAGE_HEIGHT", "WORKSPACE_BRAND_IMAGE_KILOBYTES", "WORKSPACE_BRAND_IMAGE_WIDTH",
    "WORKSPACE_BRAND_LOGO", "WORKSPACE_BRAND_LOGO_DARK", "WORKSPACE_BRAND_MARK", "WORKSPACE_BRAND_MARK_DARK", "WORKSPACE_BRAND_NAME",
    "WORKSPACE_BRAND_NAVIGATION", "WORKSPACE_BRAND_PRODUCT_NAME", "WORKSPACE_BRAND_SHAPE", "WORKSPACE_BRAND_SHARED_LOGO", "WORKSPACE_BRAND_SHARED_LOGO_DARK",
    "WORKSPACE_BRAND_SIGN_IN_LOGO", "WORKSPACE_BRAND_SIGN_IN_LOGO_DARK", "WORKSPACE_BRAND_SOUND",
  ]);

  // Signed-out visitors get only the explicitly published slots of the default organization.
  const signIn = "/workspace-api/brand/sign-in";
  assert.deepEqual((await picture({}, signIn)).json(), {});
  const productName = { value: "Northstar Portal", expectedVersion: 0 };
  assert.equal((await capability("admin.brand.update", { changes: { productName } }, ada)).status, 200);
  const vector = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1081 1081"><path d="M0 0h1081v1081H0z"/></svg>').toString("base64");
  const upload = await tool("admin_brand_image_set", { slot: "signInLogo", content: vector, expectedVersion: 0 }, administrator.headers);
  assert.equal(upload.isError ?? false, false, upload.content[0].text);
  const published = (await picture({}, signIn)).json();
  assert.deepEqual(Object.keys(published).sort(), ["productName", "signInLogo"]);
  assert.equal(published.productName, productName.value);
  const image = await picture({}, published.signInLogo.url);
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers["content-type"], "image/png");
  assert.equal(image.rawPayload.readUInt32BE(16), 132);
  assert.equal(image.rawPayload.readUInt32BE(20), 132);
  assert.equal((await picture({}, signIn + "/signInLogo/" + reference)).statusCode, 404);
  assert.equal((await picture({}, signIn + "/logo/" + reference)).statusCode, 400);
  assert.equal((await capability("admin.brand.image.set", { slot: "favicon", content: vector, expectedVersion: 0 }, noor)).status, 200);
  assert.deepEqual((await picture({}, signIn + "?workspace=harbor")).json(), published);
  assert.equal((await capability("admin.brand.update", { changes: { signInLogo: { expectedVersion: 1 } } }, ada)).status, 200);
  assert.equal((await picture({}, published.signInLogo.url)).statusCode, 404);

  // Sharing a picture publishes only its new slot, even when its bytes also back a previous override.
  const shared = await tool("admin_brand_image_set", { slot: "sharedLogo", content: vector, expectedVersion: 0 }, administrator.headers);
  assert.equal(shared.isError ?? false, false, shared.content[0].text);
  assert.equal((await capability("admin.brand.image.set", { slot: "sharedLogoDark", content: logo.toString("base64"), expectedVersion: 0 }, ada)).status, 200);
  const defaults = (await picture({}, signIn)).json();
  assert.deepEqual(Object.keys(defaults).sort(), ["productName", "sharedLogo", "sharedLogoDark"]);
  assert.deepEqual((await picture({}, defaults.sharedLogo.url)).rawPayload, image.rawPayload);
  assert.deepEqual((await picture({}, defaults.sharedLogoDark.url)).rawPayload, logo);
  assert.equal((await picture({}, published.signInLogo.url)).statusCode, 404);
  assert.equal((await capability("admin.brand.update", { changes: { sharedLogo: { expectedVersion: 1 } } }, ada)).status, 200);
  assert.equal((await picture({}, defaults.sharedLogo.url)).statusCode, 404);
  assert.equal((await picture({}, defaults.sharedLogoDark.url)).statusCode, 200);
});
