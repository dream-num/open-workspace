import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer } from "./testing.ts";

/*
 * The directory as programs and the page reach it (PE1, decision 0030): organization.people.search and get over HTTP
 * and MCP, under the organization's policy of who may find whom, finding a Chinese name by its readings with the
 * server's dictionary, and the card saying whether a person can open a document before someone mentions them there.
 */

// A Chinese name, made of its code points so that the source stays in one script.
const zhangWei = String.fromCodePoint(0x5f20, 0x4f1f);

test("the directory over HTTP and MCP: who may find whom, readings, the place first, and the card (PAT-02, PAT-08, PAT-09, PEO-005)", async (context) => {
  const { capability, mcp, person, app, database } = await accountsServer(context);
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const gus = await person("gus", "guest");
  await person("wei", "member");
  await database.accounts.putUser({ id: "wei", name: zhangWei, email: "wei@example.com" }, Date.now(), true);
  const ok = async <T>(id: string, input: object, who: Record<string, string>) => {
    const response = await capability(id, input, who);
    assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
    return response.body as T;
  };
  const names = (entries: { name: string }[]) => entries.map((entry) => entry.name).sort();

  // A Chinese name is found by its full pinyin reading and by its initial letters (PAT-09).
  assert.deepEqual(names(await ok("organization.people.search", { query: "zhangwei" }, ada)), [zhangWei]);
  assert.deepEqual(names(await ok("organization.people.search", { query: "zw" }, ada)), [zhangWei]);

  // Ada shares a document with Gus, a guest; Grace may not open it.
  const document = await ok<{ id: string }>("drive.folder.create", { name: "Plans" }, ada);
  await ok("drive.access.grant", { id: document.id, subject: { kind: "user", id: "gus" }, role: "commenter" }, ada);

  // A guest finds only the people he shares a document with, over HTTP and over MCP (PAT-02, PAT-08).
  assert.deepEqual(names(await ok("organization.people.search", { query: "", limit: 50 }, gus)), ["ada", "gus"]);
  const guests = await app("Gus's assistant", gus);
  const { result } = (await mcp("tools/call", { name: "organization_people_search", arguments: { query: "", limit: 50 } }, guests.headers)).body;
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(names(JSON.parse(result.content[0].text)), ["ada", "gus"]);
  const cards = (await mcp("tools/call", { name: "organization_people_get", arguments: { ids: ["grace", "ada"] } }, guests.headers)).body.result;
  assert.deepEqual(JSON.parse(cards.content[0].text).map((card: { id: string }) => card.id), ["ada"]);
  // A member finds the organization, the guest marked as one.
  const all = await ok<{ id: string; guest?: boolean }[]>("organization.people.search", { query: "", limit: 50 }, grace);
  assert.deepEqual(all.map((entry) => entry.id).sort(), ["ada", "grace", "gus", "wei"]);
  assert.equal(all.find((entry) => entry.id === "gus")?.guest, true);

  // In the document, its people come first; the card says Grace cannot open it before Ada mentions her (PEO-005).
  const here = await ok<{ id: string; reason: string }[]>("organization.people.search", { query: "", resource: { type: "drive.file", id: document.id }, limit: 50 }, ada);
  assert.deepEqual(here.slice(0, 2).map((entry) => [entry.id, entry.reason]).sort(), [["ada", "place"], ["gus", "place"]]);
  const open = await ok<{ id: string; canOpen?: boolean }[]>("organization.people.get", { ids: ["grace", "gus"], resource: { type: "drive.file", id: document.id } }, ada);
  assert.deepEqual(open.map((card) => [card.id, card.canOpen]), [["grace", false], ["gus", true]]);
  // Grace cannot learn who may open a document she cannot open herself.
  assert.equal((await capability("organization.people.get", { ids: ["ada"], resource: { type: "drive.file", id: document.id } }, grace)).status, 404);
});
