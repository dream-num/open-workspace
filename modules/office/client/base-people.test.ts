import assert from "node:assert/strict";
import test from "node:test";
import type { PeopleSearchInput } from "@open-workspace/core/people";
import { basePeopleProvider } from "./base-people.ts";

test("a large directory is searched a page at a time, with recent people and the host's ranking", async () => {
  const calls: PeopleSearchInput[] = [];
  const directory = basePeopleProvider(async input => {
    calls.push(input);
    const start = input.offset ?? 0;
    const count = Math.min(input.limit!, 100_000 - start);
    return {
      results: Array.from({ length: count }, (_, i) => ({ kind: "person", id: String(start + i), name: "王明" })),
      more: start + count < 100_000,
    };
  }, () => ["42"], "Guest", "initials");
  assert.equal(calls.length, 0);
  const request = { kind: "person" as const, query: "wang", offset: 0, limit: 20 };
  const first = await directory.searchPeople(request);
  assert.equal(first.more, true);
  assert.equal(first.options.length, 20);
  assert.deepEqual(calls, [{ query: "wang", kinds: ["person"], recent: ["42"], offset: 0, limit: 20 }]);
  const next = await directory.searchPeople({ ...request, offset: 20 });
  assert.equal(next.options[0].id, "20");
  assert.deepEqual(await directory.resolvePeople({ kind: "person", ids: ["20", "1"] }), [next.options[0], first.options[1]]);
  assert.equal(calls.length, 2);
});

test("visible rows share lookups, split at 50 and cache unknown IDs without listing unrelated people", async () => {
  const calls: PeopleSearchInput[] = [];
  const directory = basePeopleProvider(async input => {
    calls.push(input);
    return {
      results: input.ids!.filter(id => id !== "hidden").map(id => ({ kind: input.kinds![0], id, name: "Visible" })),
      more: false,
    };
  }, () => [], "Guest");
  const row = (id: string) => directory.resolvePeople({ kind: "person", ids: [id, id] });
  assert.deepEqual(await row(""), []);
  const ids = Array.from({ length: 52 }, (_, i) => String(i));
  const rows = await Promise.all([...ids, "0", "hidden"].map(row));
  assert.deepEqual(calls.map(input => input.ids?.length), [50, 3]);
  assert.equal(rows[0][0].avatar?.startsWith("/avatars/"), true);
  assert.deepEqual(await row("hidden"), []);
  await Promise.all(ids.map(row));
  assert.equal(calls.length, 2);
  assert.deepEqual(await directory.resolvePeople({ kind: "group", ids: ["0"] }), [{ id: "0", name: "Visible" }]);
  assert.deepEqual(calls[2], { kinds: ["group"], ids: ["0"], limit: 1 });
});

test("a late viewport lookup cannot overwrite a newer search result", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const directory = basePeopleProvider(async input => {
    if (input.ids) await waiting;
    return { results: [{ kind: "person", id: "a", name: input.ids ? "Old" : "Current" }], more: false };
  }, () => [], "Guest");
  const read = () => directory.resolvePeople({ kind: "person", ids: ["a"] });
  const earlier = read();
  const page = await directory.searchPeople({ kind: "person", query: "Current", offset: 0, limit: 20 });
  finish();
  assert.deepEqual(await earlier, page.options);
  assert.deepEqual(await read(), page.options);
});

test("failed reads can retry and a superseded search cannot replace a current label", async () => {
  let fail = true;
  const controller = new AbortController();
  const directory = basePeopleProvider(async input => {
    if (fail) {
      fail = false;
      throw new Error("Offline");
    }
    if (input.query) controller.abort();
    return { results: [{ id: "a", kind: "person", name: input.query || "Current", guest: true, picture: "/a.webp" }], more: false };
  }, () => [], "Guest");
  const read = () => directory.resolvePeople({ kind: "person", ids: ["a"] });
  await assert.rejects(read(), /Offline/);
  const current = await read();
  assert.deepEqual(current, [{ id: "a", name: "Current · Guest", avatar: "/a.webp" }]);
  await assert.rejects(directory.searchPeople({ kind: "person", query: "Old", offset: 0, limit: 20, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(await read(), current);
});
