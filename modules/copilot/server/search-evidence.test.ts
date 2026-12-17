import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupSources, searchCalls, searchPlan, sourceQuotes } from "./search-evidence.ts";

test("only plain multi-source lookups can return quotes and a plan cannot introduce another API", () => {
  assert.equal(lookupSources("Find notes in Drive and mail")?.size, 2);
  assert.equal(lookupSources("Find notes in Drive"), undefined);
  assert.equal(lookupSources("Find notes in Drive and mail then send the summary"), undefined);
  const sources = ["drive_file_search", "mail_message_search"];
  const plan = searchPlan([...sources, "drive_file_delete"]);
  assert.deepEqual(plan?.input.properties.sources.items.enum, sources);
  assert.deepEqual(searchCalls({ sources, query: "estimates" }, sources), [
    { name: sources[0], input: { query: "estimates" } },
    { name: sources[1], input: { text: "estimates", folder: "all" } },
  ]);
  for (const selected of [[], ["drive_file_delete"], ["chat_message_search"], [sources[0], sources[0]]]) {
    assert.throws(() => searchCalls({ sources: selected, query: "estimates" }, sources));
  }
});

test("a missing response cannot be presented as an empty search and quoted records retain their wording", () => {
  assert.equal(sourceQuotes("mail.message.search", { error: "failed" }), undefined);
  assert.equal(sourceQuotes("drive.file.search", { files: [] }), "");
  assert.equal(sourceQuotes("drive.file.search", { files: [{ id: "unknown" }] }), undefined);
  assert.equal(sourceQuotes("mail.message.search", {
    messages: [{ subject: "Forecast", preview: "Report\n**delayed**", private: "internal" }],
  }), "    Forecast — Report **delayed**");
});
