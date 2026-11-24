import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * GAT-29 on the server (G8; GLB-053, GLB-042, GLB-057): a multilingual Site bound to a sheet is viewed, written to and
 * exported in several languages. Ada writes it with her interface in Chinese; it declares English, French and Arabic.
 * Each visitor gets a language within the Site's, by their choice, their settings or the Site's default, never by
 * Ada's. Bound values travel typed, a date as the plain date the workbook's date system makes of its serial, a number
 * as a number, whatever language shows them; and every page of every language is served only while the visitor may
 * still see the Site, with the data asked for as the visitor at each request.
 */

const ORIGIN = "http://sites.localhost:4997";
const onOrigin = { host: "sites.localhost:4997" };

async function server(context: Parameters<typeof accountsServer>[0], database: "sqlite" | "postgres") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    made = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,localization,sites,office,exchange", WORKSPACE_SITES_ORIGIN: ORIGIN,
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await made.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await made.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] };
    return { error: Boolean(result.isError), body: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  /** The frame the workspace's page opens for someone, the pages it is served and what the page in it asks. */
  const frame = async (input: object, who: Headers) => {
    const opened = await made.call("POST", "/workspace-api/sites/frame", input, who);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = new URL(opened.body.url).pathname.split("/")[2];
    const ask = (action: string, asked?: object) => made.call("POST", "/workspace-api/sites/frame-data", { site: opened.body.info.site, ticket, action, ...(asked ? { input: asked } : {}) }, who);
    const page = async (path = "") => {
      const served = await made.server.app.inject({ method: "GET", url: `/t/${ticket}/${path}`, headers: onOrigin });
      return { status: served.statusCode, body: served.body };
    };
    return { info: opened.body.info, ticket, ask, page };
  };
  return { ...made, ok, tool, frame };
}

for (const database of ["sqlite", "postgres"] as const) {
  test(`${database}: a multilingual Site bound to a sheet is viewed, written to and exported in each visitor's language, under their own permissions (GAT-29)`, async (context) => {
    const { ok, tool, frame, person, capability, app, call } = await server(context, database);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const eve = await person("eve", "member");
    // The author works in Chinese. It decides nothing for the Site's visitors.
    await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, ada);

    // A workbook with a date and a number: 46350 is 24 November 2026 in the 1900 date system.
    const loans = (await ok("office.document.create", { kind: "sheet", name: "Loans", rows: [["Device", "Price", "Due"], ["Laptop", 1234.5, 46350]] }, ada)).id as string;
    const site = (await ok("sites.project.create", { name: "Loans", files: [
      { path: "index.html", content: "<!doctype html><html><head><title>Loans</title></head><body><h1>Loans</h1><div data-workspace-list=\"loans\"></div></body></html>" },
      { path: "fr-FR/index.html", content: "<!doctype html><html><head><title>Prêts</title></head><body><h1>Prêts</h1><div data-workspace-list=\"loans\"></div></body></html>" },
      { path: "ar-SA/index.html", content: "<!doctype html><html><head><title>قروض</title></head><body><h1>قروض</h1></body></html>" },
      { path: "about.html", content: "<p>About</p>" },
    ] }, ada)).id as string;

    // A person's program declares the languages, as the editor's Settings do. Tags are kept in their canonical form.
    const program = await app("Claude", ada);
    const refused = await tool("sites_draft_update", { site, baseVersion: 1, settings: { languages: { supported: ["en-US", "fr-FR"], default: "de-DE", routing: "prefix" } } }, program.headers);
    assert.equal(refused.error, true);
    assert.match(String(refused.body), /default language is one of the supported/);
    const declared = await tool("sites_draft_update", { site, baseVersion: 1, settings: { languages: { supported: ["en-us", "fr-FR", "ar-SA"], default: "en-US", routing: "prefix" } } }, program.headers);
    assert.equal(declared.error, false, String(declared.body));
    assert.deepEqual((await ok("sites.project.get", { site }, ada)).languages, { supported: ["en-US", "fr-FR", "ar-SA"], default: "en-US", routing: "prefix" });
    const bound = await ok("sites.binding.create", { site, baseVersion: 2, binding: {
      name: "loans", source: loans, target: { range: "A1:C2", as: "Loans" }, operations: ["list", "append"], allow: { download: true },
      fields: [{ header: "Device", required: true }, { header: "Price", type: "number" }, { header: "Due", type: "date" }],
    } }, ada);
    await ok("sites.release.publish", { site }, ada);
    for (const who of ["grace", "eve"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: who }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: loans, subject: { kind: "user", id: "grace" }, role: "editor" }, ada);

    // The author is shown the Site's default: Chinese is not one of its languages, and her own language decides nothing.
    const authors = await frame({ site }, ada);
    assert.deepEqual([authors.info.language.tag, authors.info.language.source], ["en-US", "default"]);
    // Grace's settings ask for English; she chooses Arabic, written right to left, and is served its own page so marked.
    const english = await frame({ site }, grace);
    assert.deepEqual([english.info.language.tag, english.info.language.source, english.info.language.supported.map((entry: { tag: string; direction: string }) => `${entry.tag}:${entry.direction}`)],
      ["en-US", "settings", ["en-US:ltr", "fr-FR:ltr", "ar-SA:rtl"]]);
    assert.match((await english.page("")).body, /<html lang="en-US" dir="ltr"><head><script src=/);
    const arabic = await frame({ site, language: "ar" }, grace);
    assert.deepEqual([arabic.info.language.tag, arabic.info.language.direction, arabic.info.language.source], ["ar-SA", "rtl", "chosen"]);
    const arabicPage = await arabic.page("");
    assert.match(arabicPage.body, /<html lang="ar-SA" dir="rtl">/);
    assert.match(arabicPage.body, /قروض/);
    // A page the language does not have is the default's, marked with the visitor's language.
    assert.match((await arabic.page("about")).body, /^<html lang="ar-SA" dir="rtl"><script src="[^"]*"[^>]*><\/script><p>About<\/p><\/html>$/);
    // The frame's information, asked again, still says the language the frame was opened in.
    assert.equal((await call("POST", "/workspace-api/sites/frame-info", { site, ticket: arabic.ticket }, grace)).body.language.tag, "ar-SA");
    // Eve chooses French: two visitors of one release read it in two languages at once.
    const french = await frame({ site, language: "fr-FR" }, eve);
    assert.match((await french.page("")).body, /Prêts/);
    assert.equal((await arabic.page("")).status, 200);

    // Typed values, whatever language shows them (GLB-042): a number is a number, a date the plain date of its serial.
    const read = (await arabic.ask("binding.query", { binding: "loans" })).body;
    assert.deepEqual(read.records, [{ Device: "Laptop", Price: 1234.5, Due: "2026-11-24" }]);
    assert.deepEqual([read.fields.map((field: { type: string }) => field.type), read.format.dateSystem], [["text", "number", "date"], "1900"]);
    // Writing takes typed values too: a date as a plain date, never a date as some language writes it.
    const wrong = await arabic.ask("binding.append", { binding: "loans", values: { Device: "Camera", Price: 800, Due: "01/12/2026" }, submission: "loan-0000001" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.message, /Due is a date, written as 2026-11-24/);
    const added = await arabic.ask("binding.append", { binding: "loans", values: { Device: "Camera", Price: 800, Due: "2026-12-01" }, submission: "loan-0000002" });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    // The download is the same canonical file in every language: no grouping, no localized dates.
    const exported = await ok("sites.binding.export", { site, binding: bound.binding.id }, grace);
    assert.equal(exported.content, "Device,Price,Due\r\nLaptop,1234.5,2026-11-24\r\nCamera,800,2026-12-01\r\n");
    // Eve sees the Site and not the workbook: the French page is hers, the data is not (GLB-053).
    assert.equal((await french.ask("binding.query", { binding: "loans" })).status, 403);
    assert.equal((await capability("sites.binding.export", { site, binding: bound.binding.id }, eve)).status, 403);

    // No page of any language outlives the permission: access taken away ends at the next request (GLB-057).
    await ok("sites.access.revoke", { site, subject: { kind: "user", id: "eve" } }, ada);
    // A Site no longer shared with Eve is answered as one that is not there, in every language.
    for (const path of ["", "fr-FR/index.html", "about"]) {
      const gone = await french.page(path);
      assert.deepEqual([gone.status, /You need access/.test(gone.body), /Pr\u00eats|About/.test(gone.body)], [404, true, false], path);
    }
    assert.equal((await capability("sites.project.get", { site }, eve)).status, 404);

    // Taking the declaration away leaves pages that say their own language.
    const current = (await ok("sites.project.get", { site }, ada)).version as number;
    await ok("sites.draft.update", { site, baseVersion: current, settings: { languages: null } }, ada);
    assert.equal("languages" in (await ok("sites.project.get", { site }, ada)), false);
  });
}
