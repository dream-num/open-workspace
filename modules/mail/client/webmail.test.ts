import assert from "node:assert/strict";
import { test } from "node:test";
import { addressList, draftsOf, type Draft } from "./drafts.ts";
import { mailboxAnswers } from "./scope.ts";
import { asksSomething, parseSearch, searchText } from "./search.ts";

/* Web Mail's rules in the page (E2): what the search box means, answers kept to their mailbox, drafts per mailbox. */

test("the search box reads Gmail's operators into the conditions the server answers (MAIL-027)", () => {
  const query = parseSearch("from:carol subject:(march invoice) after:2024/01/01 before:2024-12-31 has:attachment total");
  assert.equal(query.from, "carol");
  assert.equal(query.subject, "march invoice");
  assert.equal(query.after, new Date(2024, 0, 1).getTime());
  assert.equal(query.before, new Date(2024, 11, 31).getTime());
  assert.equal(query.hasAttachment, true);
  assert.equal(query.text, "total");
  assert.equal(query.folder, "all");
  assert.deepEqual(parseSearch("in:sent -has:attachment to:bob@openworkspace.test"), { folder: "sent", hasAttachment: false, to: "bob@openworkspace.test" });
  // What is not an operator, or not a date, is looked for as words.
  assert.deepEqual(parseSearch("\"exact words\" after:yesterday"), { folder: "all", text: "exact words after:yesterday" });
  // The options and the box say the same.
  assert.equal(searchText(query), "from:carol subject:(march invoice) after:2024/01/01 before:2024/12/31 has:attachment total");
  assert.deepEqual(parseSearch(searchText(query)), query);
  assert.equal(asksSomething(parseSearch("in:inbox")), false);
  assert.equal(asksSomething(parseSearch("hello")), true);
});

test("an answer is kept only by the mailbox that asked, and only when it is the latest (MAIL-023)", async () => {
  const answers = mailboxAnswers();
  answers.switchTo("support@openworkspace.test");
  let release!: (value: string[]) => void;
  const late = answers.ask("list", "support@openworkspace.test", () => new Promise<string[]>((resolve) => { release = resolve; }));
  answers.switchTo("alice@openworkspace.test");
  const own = await answers.ask("list", "alice@openworkspace.test", async () => ["Alice's"]);
  release(["support's"]);
  assert.deepEqual(own, { value: ["Alice's"] });
  assert.equal(await late, undefined);
  // A later question of the same kind in the same mailbox wins too, and a refusal that came too late is dropped.
  const first = answers.ask("list", "alice@openworkspace.test", () => new Promise<string>((resolve) => setTimeout(() => resolve("first"), 10)));
  const second = await answers.ask("list", "alice@openworkspace.test", async () => "second");
  assert.deepEqual(second, { value: "second" });
  assert.equal(await first, undefined);
  const refused = answers.ask("thread", "alice@openworkspace.test", () => new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error("forbidden")), 10)));
  answers.switchTo("support@openworkspace.test");
  assert.equal(await refused, undefined);
  await assert.rejects(answers.ask("thread", "support@openworkspace.test", async () => { throw new Error("forbidden"); }), /forbidden/);
});

test("a draft keeps the mailbox it was started from, and each mailbox shows only its own (MAIL-023)", () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
  const drafts = draftsOf(storage, "ada");
  const draft: Draft = { send: "s1", mode: "new", from: "support@openworkspace.test", to: "bob@openworkspace.test", cc: "", bcc: "", subject: "Hi", text: "", attachments: [] };
  drafts.put(draft);
  assert.deepEqual(drafts.get("support@openworkspace.test"), draft);
  assert.equal(drafts.get("alice@openworkspace.test"), undefined);
  assert.equal(draftsOf(storage, "grace").get("support@openworkspace.test"), undefined);
  drafts.remove("support@openworkspace.test");
  assert.equal(drafts.get("support@openworkspace.test"), undefined);
  // With no room for its files, the draft is kept without them.
  let calls = 0;
  const full = { ...storage, setItem: (key: string, value: string) => { if (calls++ === 0) throw new Error("QuotaExceededError"); kept.set(key, value); } };
  draftsOf(full, "ada").put({ ...draft, attachments: [{ name: "big.bin", type: "application/octet-stream", size: 3, content: "AAAA" }] });
  assert.deepEqual(drafts.get("support@openworkspace.test")?.attachments, []);
  assert.deepEqual(addressList("bob@openworkspace.test, <carol@example.com>; dave@example.com"), ["bob@openworkspace.test", "carol@example.com", "dave@example.com"]);
});
