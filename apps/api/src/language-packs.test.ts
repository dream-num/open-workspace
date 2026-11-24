import assert from "node:assert/strict";
import { test } from "node:test";
import { revisionPack } from "@open-workspace/core/language-packs";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

const publish = "localization.catalog.publish";
const entry = (source: string, text: string, reviewed = true) => ({ source, text, reviewed });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: organizations publish language packs with versions, conflicts and rollback (GAT-08, GLB-022, GLB-023)`, async (context) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, person, organization, database, mcp, app } = await accountsServer(context, {
      WORKSPACE_MODULES: "organization,admin,localization", ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) context.after(() => pg.stop()); });
    await organization("other", "Other");
    const ada = await person("ada", "owner");
    const lin = await person("lin", "admin");
    const grace = await person("grace", "member");
    const noor = await person("noor", "admin", "other");

    // Only administrators manage packs; the release's languages are listed with their state.
    const pack = { locale: "zh-cn", entries: { "drive.moveToTrash": entry("Move to trash", "丢进纸篓") }, expectedVersion: 0 };
    assert.equal((await capability(publish, pack, grace)).status, 403);
    const listed = (await capability("localization.catalog.list", {}, ada)).body;
    assert.equal(listed.mode, "bundled");
    assert.equal(listed.languages.length, 19);
    assert.deepEqual(listed.languages.find((language: { locale: string }) => language.locale === "de-DE"), { locale: "de-DE", bundled: "fallback" });

    // Problems refuse a pack and are listed by validate; a glossary's terms only warn.
    await capability("localization.glossary.save", { id: "brand", from: "en", to: "zh-CN", expectedVersion: 0, terms: [{ source: "trash", target: "回收站" }] }, ada);
    const checked = (await capability("localization.catalog.validate", {
      locale: "zh-CN", glossary: "brand",
      entries: { ...pack.entries, "drive.copyOf": entry("Copy of {name}", "{title} 的副本"), "drive.open": entry("Open", "<script>x</script>") },
    }, ada)).body;
    assert.equal(checked.valid, false);
    assert.deepEqual(checked.problems.map(({ code }: { code: string }) => code), ["arguments", "markup"]);
    assert.deepEqual(checked.warnings.map(({ id }: { id: string }) => id), ["drive.moveToTrash"]);
    const refused = await capability(publish, { ...pack, entries: { "drive.copyOf": entry("Copy of {name}", "{title}") } }, ada);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /arguments differ/);
    // A language the release does not translate needs packs the deployment manages.
    const german = await capability(publish, { locale: "de-DE", entries: { "drive.moveToTrash": entry("Move to trash", "In den Papierkorb") }, expectedVersion: 0 }, ada);
    assert.equal(german.status, 400);
    assert.match(german.body.message, /WORKSPACE_I18N_CATALOG_MODE=managed/);

    // Two administrators publish at once from the same version: one wins, the other conflicts.
    const first = await capability(publish, pack, ada);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual([first.body.locale, first.body.version, first.body.kind, first.body.entries, first.body.reviewed], ["zh-CN", 1, "override", 1, 1]);
    const racing = await Promise.all([
      capability(publish, { ...pack, entries: { "drive.moveToTrash": entry("Move to trash", "移至回收站") }, expectedVersion: 1 }, ada),
      capability(publish, { ...pack, entries: { "drive.moveToTrash": entry("Move to trash", "删除", false) }, expectedVersion: 1 }, lin),
    ]);
    assert.deepEqual(racing.map(({ status }) => status).sort(), [200, 409]);
    const winner = racing.find(({ status }) => status === 200)!.body;
    assert.equal(winner.version, 2);

    // The context of the organization's members names the version, so caches are keyed by organization and version.
    await capability("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, grace);
    const revision = (await capability("localization.preferences.get", {}, grace)).body.context.catalogRevision as string;
    assert.deepEqual(revisionPack(revision), { locale: "zh-CN", version: 2 });
    assert.ok(revision.endsWith(winner.hash.slice(0, 16)));
    const texts = (await capability("localization.catalog.texts", { locale: "zh-CN", version: 2 }, grace)).body;
    assert.deepEqual(texts.entries["drive.moveToTrash"].source, "Move to trash");
    assert.equal((await capability("localization.catalog.texts", { locale: "zh-CN", version: 1 }, noor)).status, 404);
    // Another organization's members still read the release's texts.
    assert.equal((await capability("localization.preferences.get", {}, noor)).body.context.catalogRevision, "bundled");

    // A rollback publishes version 1's texts again as version 3, and history keeps every version.
    assert.equal((await capability("localization.catalog.rollback", { locale: "zh-CN", version: 1, expectedVersion: 1 }, ada)).status, 409);
    const restored = await capability("localization.catalog.rollback", { locale: "zh-CN", version: 1, expectedVersion: 2 }, ada);
    assert.equal(restored.status, 200);
    assert.deepEqual([restored.body.version, restored.body.restores, restored.body.hash], [3, 1, first.body.hash]);
    const read = (await capability("localization.catalog.get", { locale: "zh-CN" }, ada)).body;
    assert.deepEqual(read.history.map(({ version }: { version: number }) => version), [3, 2, 1]);
    assert.equal(read.entries["drive.moveToTrash"].text, "丢进纸篓");
    assert.equal((await capability("localization.catalog.get", { locale: "zh-CN" }, noor)).status, 404);

    // Each publication is a declared event of its organization.
    const events = (await database.work.outbox.list({ workspace: "default", type: "localization.catalog.published", limit: 10 })).reverse();
    assert.deepEqual(events.map(({ data }) => (data as { version: number }).version), [1, 2, 3]);
    assert.deepEqual((events[2].data as { restores: number }).restores, 1);
    assert.deepEqual(await database.work.outbox.list({ workspace: "other", type: "localization.catalog.published", limit: 10 }), []);

    // Over MCP: a member's app reads the texts; publishing is administration, left out until the organization opens it.
    const reader = await app("Grace's assistant", grace, "read");
    const tool = async (name: string, args: object, headers: Record<string, string>) => (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    const overMcp = await tool("localization_catalog_texts", { locale: "zh-CN", version: 3 }, reader.headers);
    assert.equal(overMcp.isError ?? false, false, overMcp.content[0].text);
    assert.equal(JSON.parse(overMcp.content[0].text).hash, first.body.hash);
    const administrator = await app("Ada's administration client", ada, "read write administer");
    const next = { ...pack, locale: "zh-CN", expectedVersion: 3 };
    assert.equal((await tool("localization_catalog_publish", next, administrator.headers)).isError, true);
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
    const published = await tool("localization_catalog_publish", next, administrator.headers);
    assert.equal(published.isError ?? false, false, published.content[0].text);
    assert.equal(JSON.parse(published.content[0].text).version, 4);
  });

  test(`${engine}: a deployment that manages its packs takes the other languages' packs (GLB-022, GLB-024)`, async (context) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, person } = await accountsServer(context, {
      WORKSPACE_MODULES: "organization,admin,localization", WORKSPACE_I18N_CATALOG_MODE: "managed",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) context.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const draft = { "drive.moveToTrash": entry("Move to trash", "In den Papierkorb", false), "drive.copyOf": entry("Copy of {name}", "Kopie von {name}") };
    const published = await capability(publish, { locale: "de-DE", entries: draft, expectedVersion: 0 }, ada);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.deepEqual([published.body.kind, published.body.entries, published.body.reviewed], ["managed", 2, 1]);
    const listed = (await capability("localization.catalog.list", {}, ada)).body;
    assert.equal(listed.mode, "managed");
    const german = listed.languages.find((language: { locale: string }) => language.locale === "de-DE");
    assert.equal(german.bundled, "fallback");
    assert.equal(german.pack.version, 1);
  });
}
