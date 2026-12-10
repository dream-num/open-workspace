import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Finding and ordering files for programs, through HTTP and MCP against the composed server on both databases
 * (G5; GLB-047, GLB-048, GLB-012, GLB-056; GAT-25, GAT-26). The rules of each language and of the cursors are in
 * platform/intl's tests and in modules/drive/server/search.test.ts; here they hold for real callers with real
 * grants, and the same on SQLite and PostgreSQL, since the order is made by the server and not by a database.
 */

interface Found { id: string; name: string; kind: string; mine: boolean; role: string; modifiedAt: number; matched?: { field: string; language: string; alias?: string } }
interface Page { files: Found[]; nextCursor?: string; sort: { by: string; order: string; collation: { locale: string; rules: string; numeric: boolean; version: string } } }

const names = ["张伟的预算", "王芳的计划", "李娜的报告", "阿强的笔记", "田中さんのレポート", "鈴木さんの議事録", "김민준 보고서", "이서연 계획", "تقرير محمد", "ميزانية فاطمة", "Zoë's notes", "apple", "Äpfel", "File 10", "File 2", "zebra"];
const chinese = ["阿强的笔记", "李娜的报告", "鈴木さんの議事録", "田中さんのレポート", "王芳的计划", "张伟的预算", "Äpfel", "apple", "File 2", "File 10", "zebra", "Zoë's notes", "تقرير محمد", "ميزانية فاطمة", "김민준 보고서", "이서연 계획"];
const english = ["Äpfel", "apple", "File 2", "File 10", "zebra", "Zoë's notes", "تقرير محمد", "ميزانية فاطمة", "김민준 보고서", "이서연 계획", "张伟的预算", "李娜的报告", "王芳的计划", "田中さんのレポート", "鈴木さんの議事録", "阿强的笔记"];

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0], modules = "organization,authorization,files,drive,admin,localization", more: Record<string, string> = {}) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", ...more, ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) })
      .finally(() => { if (pg) t.after(() => pg.stop()); });
    const hedy = await app.person("hedy", "owner");
    const grace = await app.person("grace", "member");
    const program = await app.app("Finder", grace);
    const http = async <T = Page>(id: string, input: object, who: Headers = grace): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    /** A capability as an MCP tool, called by the program signed in for Grace: its answer, or its refusal. */
    const tool = async (id: string, input: object) => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, program.headers);
      assert.ok(body.result, JSON.stringify(body));
      return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
    };
    const mcp = async (input: object): Promise<Page> => {
      const answer = await tool("drive.file.search", input);
      assert.ok(!answer.refused, answer.text);
      return answer.body as Page;
    };
    /** A file of `who`, made as the page makes one. */
    const make = async (name: string, who: Headers = grace, kind = "doc") => {
      const made = await app.call("POST", routes.files, { kind, name, parentId: null }, who);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.id as string;
    };
    /** Every page, following the cursors, over HTTP or as the program's tool. */
    const pages = async (input: object, by: (input: object) => Promise<Page>) => {
      const found: string[][] = [];
      const cursors: string[] = [];
      for (let cursor: string | undefined, guard = 0; guard < 50; guard++) {
        const page = await by({ ...input, ...(cursor ? { cursor } : {}) });
        found.push(page.files.map((file) => file.name));
        if (!page.nextCursor) break;
        cursors.push(cursor = page.nextCursor);
      }
      return { found, cursors };
    };
    return { app, hedy, grace, program, http, tool, mcp, make, pages };
  };

  test(`${engine}: GAT-25: names in several languages keep the server's order across pages, old cursors end with the sorting locale, and ids stay as they are`, async (t) => {
    const { app, grace, http, tool, mcp, make, pages } = await start(t);
    const ids = new Map<string, string>();
    for (const name of names) ids.set(name, await make(name));

    // The same order page by page over HTTP and as an MCP tool, in any page size, and stated in every answer.
    const overHttp = await pages({ collation: "zh-CN", limit: 5 }, (input) => http("drive.file.search", input));
    assert.deepEqual(overHttp.found.flat(), chinese);
    assert.deepEqual(overHttp.found.map((page) => page.length), [5, 5, 5, 1]);
    assert.deepEqual((await pages({ collation: "zh-CN", limit: 3 }, mcp)).found.flat(), chinese);
    assert.deepEqual((await pages({ collation: "en-US", limit: 7 }, mcp)).found.flat(), english);
    const first = await http("drive.file.search", { collation: "zh-CN", limit: 5 });
    assert.deepEqual({ ...first.sort, collation: { ...first.sort.collation, version: undefined } }, { by: "name", order: "asc", collation: { locale: "zh-CN", rules: "default", numeric: true, version: undefined } });
    assert.match(first.sort.collation.version, /^icu-[\d.]+\/cldr-[\d.]+\/unicode-[\d.]+$/);
    // A cursor made over HTTP continues as a tool, and the other way round: it is one order on one server.
    assert.deepEqual((await mcp({ collation: "zh-CN", limit: 5, cursor: first.nextCursor })).files.map((file) => file.name), chinese.slice(5, 10));
    // Asked twice, the same page: the order is the server's and stable.
    assert.deepEqual(await http("drive.file.search", { collation: "zh-CN", limit: 5 }), first);

    // Without a collation named the order follows the caller's interface language, and says so.
    const set = async (uiLocale: string, expectedVersion: number) =>
      assert.equal((await app.capability("localization.preferences.update", { changes: { uiLocale: { value: uiLocale, expectedVersion } } }, grace)).status, 200);
    assert.equal((await http("drive.file.search", {})).sort.collation.locale, "en-US");
    await set("zh-CN", 0);
    const own = await http("drive.file.search", { limit: 5 });
    assert.equal(own.sort.collation.locale, "zh-CN");
    assert.deepEqual(own.files.map((file) => file.name), chinese.slice(0, 5));
    assert.ok(own.nextCursor);
    assert.deepEqual((await http("drive.file.search", { limit: 5, cursor: own.nextCursor })).files.map((file) => file.name), chinese.slice(5, 10));

    // The sorting locale is switched: the old cursor is refused by name, over HTTP and as a tool, and nothing is listed from it.
    await set("en-US", 1);
    const stale = await app.capability("drive.file.search", { limit: 5, cursor: own.nextCursor }, grace);
    assert.equal(stale.status, 412, JSON.stringify(stale.body));
    assert.equal(stale.body.code, "precondition_failed");
    assert.deepEqual(stale.body.detail, { reason: "cursor_expired" });
    assert.equal(stale.body.files, undefined);
    const staleTool = await tool("drive.file.search", { limit: 5, cursor: own.nextCursor });
    assert.ok(staleTool.refused);
    assert.equal(staleTool.body.code, "precondition_failed");
    assert.deepEqual(staleTool.body.detail, { reason: "cursor_expired" });
    for (const other of [{ collation: "zh-TW" }, { collation: "zh-CN-u-co-stroke" }, { collation: "zh-CN", order: "desc" }, { collation: "zh-CN", sort: "modifiedAt" }, { collation: "zh-CN", query: "报告" }]) {
      assert.equal((await app.capability("drive.file.search", { ...other, limit: 5, cursor: own.nextCursor }, grace)).status, 412, JSON.stringify(other));
    }
    // Starting again without it gives the new order, and the old order is still there for whoever names it.
    assert.deepEqual((await http("drive.file.search", { limit: 5 })).files.map((file) => file.name), english.slice(0, 5));
    assert.deepEqual((await http("drive.file.search", { collation: "zh-CN", limit: 5, cursor: own.nextCursor })).files.map((file) => file.name), chinese.slice(5, 10));
    assert.equal((await app.capability("drive.file.search", { cursor: "not a cursor" }, grace)).status, 400);
    assert.equal((await app.capability("drive.file.search", { collation: "not a tag" }, grace)).status, 400);

    // Ids are what they were when the files were made, in every order and language; nothing is folded or renamed.
    const listed = await http<{ id: string; name: string }[]>("drive.file.list", {});
    assert.deepEqual(new Map(listed.map((file) => [file.name, file.id])), ids);
    for (const collation of ["zh-CN", "en-US", "tr-TR", "ar-SA"]) {
      const all = await http("drive.file.search", { collation });
      assert.deepEqual(new Map(all.files.map((file) => [file.name, file.id])), ids, collation);
    }
    // Two files of one name stand in the order of their ids, as the bytes they are, in any language.
    const twins = [await make("Twin"), await make("Twin")].sort();
    for (const collation of ["tr-TR", "en-US"]) {
      assert.deepEqual((await http("drive.file.search", { query: "twin", collation })).files.map((file) => file.id), twins, collation);
    }
    // The time is a number of milliseconds and the names are as written: no display text stands in for a value.
    assert.ok(first.files.every((file) => Number.isInteger(file.modifiedAt) && typeof file.mine === "boolean"));
  });

  test(`${engine}: GAT-26: names are found in their own language as written, by alias too, and a file without permission is in no result`, async (t) => {
    const { app, hedy, grace, http, tool, mcp, make, pages } = await start(t, "organization,authorization,files,drive,office,exchange,knowledge,admin,localization", { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    for (const name of names) await make(name);
    // Hedy's own files, which Grace has no role on: the same words in the same languages.
    const secret = await make("机密报告 Q3", hedy);
    const hidden = [secret, await make("秘密のレポート", hedy), await make("비밀 보고서", hedy), await make("تقرير سري", hedy), await make("Secret report", hedy), await make("File 3", hedy)];

    const found = async (query: string, more: object = {}) => (await http("drive.file.search", { query, ...more })).files.map((file) => file.name);
    // Each language by its own words and letters; the name comes back as it was written.
    assert.deepEqual(await found("报告"), ["李娜的报告"]);
    assert.deepEqual(await found("れぽーと"), ["田中さんのレポート"]);
    assert.deepEqual(await found("보고서"), ["김민준 보고서"]);
    assert.deepEqual(await found("تقرير"), ["تقرير محمد"]);
    assert.deepEqual(await found("zoe NOTES"), ["Zoë's notes"]);
    assert.deepEqual(await found("apfel"), ["Äpfel"]);
    assert.deepEqual(await found("apfel", { language: "sv-SE" }), []);
    assert.deepEqual(await found("告"), []);
    const byTool = await mcp({ query: "报告" });
    assert.deepEqual(byTool.files.map(({ name, matched }) => ({ name, matched })), [{ name: "李娜的报告", matched: { field: "name", language: "zh" } }]);
    assert.deepEqual(byTool, await http("drive.file.search", { query: "报告" }));

    // Nothing of Hedy's is in any answer of Grace's: not in a hit, not in a page, not in the text of an answer.
    const everything = await pages({ limit: 4 }, (input) => http("drive.file.search", input));
    assert.deepEqual(everything.found.flat().sort(), [...names].sort());
    assert.deepEqual(everything.found.map((page) => page.length), [4, 4, 4, 4]);
    for (const query of ["机密", "秘密", "비밀", "سري", "secret", "file 3", "Q3"]) {
      const answer = await app.capability("drive.file.search", { query }, grace);
      assert.equal(answer.status, 200);
      assert.ok(!hidden.some((id) => JSON.stringify(answer.body).includes(id)) && !/Secret|机密|秘密|비밀|سري/.test(JSON.stringify(answer.body)), query);
      assert.ok(!hidden.some((id) => (answer.body as Page).files.some((file) => file.id === id)));
      const viaTool = await tool("drive.file.search", { query });
      assert.ok(!hidden.some((id) => viaTool.text.includes(id)), query);
    }
    assert.deepEqual(await found("file"), ["File 2", "File 10"]);
    // Hedy finds her own, and Grace's only where they were shared: none were.
    assert.deepEqual((await http("drive.file.search", { query: "报告" }, hedy)).files.map((file) => file.name), ["机密报告 Q3"]);

    // A grant puts the file into Grace's results, with her role; taking it away takes it out again, at once.
    const grant = { id: secret, subject: { kind: "user", id: "grace" } };
    await http("drive.access.grant", { ...grant, role: "viewer" }, hedy);
    const shared = await http("drive.file.search", { query: "报告", collation: "zh-CN" });
    assert.deepEqual(shared.files.map(({ name, mine, role }) => ({ name, mine, role })), [{ name: "机密报告 Q3", mine: false, role: "viewer" }, { name: "李娜的报告", mine: true, role: "manager" }]);
    const paged = await http("drive.file.search", { query: "报告", collation: "zh-CN", limit: 1 });
    assert.ok(paged.nextCursor);
    await http("drive.access.revoke", grant, hedy);
    // The cursor Grace holds was made while she saw two files. The page after it holds what she may see now.
    assert.deepEqual((await http("drive.file.search", { query: "报告", collation: "zh-CN", limit: 1, cursor: paged.nextCursor })).files.map((file) => file.name), ["李娜的报告"]);
    assert.deepEqual(await found("报告"), ["李娜的报告"]);

    // An alias the catalog has: the name an Office file was imported under. The hit says it, and the name stays.
    const imported = await app.call("POST", routes.files, { kind: "sheet", name: "季度预测", parentId: null, importName: "Q3 forecast.xlsx" }, grace);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const byAlias = await http("drive.file.search", { query: "forecast" });
    assert.deepEqual(byAlias.files.map(({ name, matched }) => ({ name, matched })), [{ name: "季度预测", matched: { field: "alias", language: "en-US", alias: "Q3 forecast.xlsx" } }]);
    assert.equal((await http<{ id: string; name: string }[]>("drive.file.list", {})).find((file) => file.id === imported.body.id)?.name, "季度预测");

    // What a model is given comes from the same permission (K1): the passages of names Grace may not read are not hers.
    const passages = async (query: string, who: Headers) => (await http<KnowledgeSearchPage>("knowledge.search", { query }, who)).passages;
    const end = Date.now() + 30_000;
    while (!(await passages("机密报告", hedy)).some((passage) => passage.resource.id === secret) && Date.now() < end) await wait(75);
    assert.ok((await passages("机密报告", hedy)).some((passage) => passage.resource.id === secret));
    for (const query of ["机密报告", "秘密のレポート", "Secret report"]) {
      assert.ok(!(await passages(query, grace)).some((passage) => hidden.includes(passage.resource.id)), query);
    }
  });

  test(`${engine}: DS1: Drive's search query filters the same over HTTP and MCP, within what the caller may see`, async (t) => {
    const { app, hedy, grace, http, mcp, make } = await start(t);
    const plan = await make("Quarterly plan");
    await make("Quarterly numbers", grace, "sheet");
    await make("Quarterly deck", grace, "slide");
    const old = await make("Quarterly archive");
    await make("Quarterly folder", grace, "folder");
    const theirs = await make("Quarterly review", hedy, "sheet");
    await make("Quarterly secret", hedy, "sheet");
    await http("drive.access.grant", { id: theirs, subject: { kind: "user", id: "grace" }, role: "viewer" }, hedy);
    assert.equal((await app.call("PATCH", routes.file(plan), { starred: true }, grace)).status, 200);
    assert.equal((await app.call("PATCH", routes.file(old), { trashedAt: Date.now() }, grace)).status, 200);

    const both = async (input: object) => {
      const overHttp = await http("drive.file.search", { sort: "name", collation: "en-US", ...input });
      const asTool = await mcp({ sort: "name", collation: "en-US", ...input });
      assert.deepEqual(asTool, overHttp, JSON.stringify(input));
      return overHttp.files.map((file) => file.name);
    };
    assert.deepEqual(await both({ q: "quarterly" }), ["Quarterly deck", "Quarterly folder", "Quarterly numbers", "Quarterly plan", "Quarterly review"]);
    assert.deepEqual(await both({ q: "quarterly type:spreadsheet" }), ["Quarterly numbers", "Quarterly review"]);
    assert.deepEqual(await both({ q: "type:spreadsheet -owner:me" }), ["Quarterly review"]);
    assert.deepEqual(await both({ q: "in:shared-with-me" }), ["Quarterly review"]);
    assert.deepEqual(await both({ q: "owner:me type:folder" }), ["Quarterly folder"]);
    assert.deepEqual(await both({ q: "is:starred" }), ["Quarterly plan"]);
    assert.deepEqual(await both({ q: "is:trashed" }), ["Quarterly archive"]);
    assert.deepEqual(await both({ type: "slide", owner: "me" }), ["Quarterly deck"]);
    const today = new Date().toISOString().slice(0, 10);
    assert.deepEqual(await both({ q: `quarterly after:${today} title:plan`, timeZone: "UTC" }), ["Quarterly plan"]);
    assert.deepEqual(await both({ q: `before:${today}`, timeZone: "UTC" }), []);
    // Hedy's file that was not shared is in no answer of Grace's, whatever the filters say.
    assert.deepEqual(await both({ q: "secret" }), []);
    assert.deepEqual(await both({ owner: "hedy" }), ["Quarterly review"]);
    // A filter written wrong is refused with its field, over HTTP and as a tool.
    const wrong = await app.capability("drive.file.search", { location: "nowhere" }, grace);
    assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
    const wrongZone = await app.capability("drive.file.search", { modifiedAfter: today, timeZone: "Mars/Olympus" }, grace);
    assert.equal(wrongZone.status, 400, JSON.stringify(wrongZone.body));
  });

  test(`${engine}: a page of drive.file.search holds 100 files unless the caller names a limit, of at most 1000`, async (t) => {
    const { app, grace, http, make } = await start(t);
    for (const name of ["a", "b", "c", "d"]) await make(name);
    assert.equal((await http("drive.file.search", {})).files.length, 4);
    const page = await http("drive.file.search", { limit: 2 });
    assert.deepEqual(page.files.map((file) => file.name), ["a", "b"]);
    assert.ok(page.nextCursor);
    assert.equal((await http("drive.file.search", { limit: 1000 })).files.length, 4);
    for (const limit of [0, 1001, 1.5]) assert.equal((await app.capability("drive.file.search", { limit }, grace)).status, 400, String(limit));
  });
}
