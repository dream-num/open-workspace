import assert from "node:assert/strict";
import { test } from "node:test";
import { evidenceLinks, verifiedLink, exactResult, lookupSources, searchCalls, searchPlan, sourceQuotes } from "./search-evidence.ts";

test("only plain multi-source lookups can return quotes and a plan cannot introduce another API", () => {
  assert.equal(lookupSources("Find notes in Drive and mail")?.size, 2);
  assert.equal(lookupSources("Find notes in Drive"), undefined);
  assert.equal(lookupSources("Find notes in Drive and mail then send the summary"), undefined);
  const sources = ["drive_file_search", "mail_message_search"];
  const plan = searchPlan([...sources, "drive_file_delete"]);
  const allowed = ["drive", "mail"];
  assert.deepEqual(plan?.input.properties.sources.items.enum, allowed);
  assert.deepEqual(searchCalls({ sources: allowed, query: "estimates" }, allowed), searchCalls({ sources, query: "estimates" }, allowed));
  assert.deepEqual(searchCalls({ sources, query: "estimates" }, allowed), [
    { name: sources[0], input: { query: "estimates" } },
    { name: sources[1], input: { text: "estimates", folder: "all" } },
  ]);
  for (const selected of [[], ["drive_file_delete"], ["chat_message_search"], ["drive", sources[0]], ["chat"], [sources[0], sources[0]]]) {
    assert.throws(() => searchCalls({ sources: selected, query: "estimates" }, allowed));
  }
});

test("a missing response cannot be presented as an empty search and quoted records retain their wording", () => {
  assert.equal(sourceQuotes("mail.message.search", { error: "failed" }), undefined);
  assert.equal(sourceQuotes("drive.file.search", { files: [] }), "");
  for (const status of [{ error: "failed" }, { injectionFlagged: true }, { requiresDetailReview: true }, { truncated: true }]) {
    assert.equal(sourceQuotes("drive.file.search", { files: [{ name: "A" }], ...status }), undefined);
    const files = Array.from({ length: 5 }, (_, i) => ({ name: "Item " + i }));
    assert.equal(sourceQuotes("drive.file.search", { files: [...files, { name: "B", ...status }] }), undefined);
  }
  assert.equal(sourceQuotes("drive.file.search", { files: [{ id: "unknown" }] }), undefined);
  assert.equal(sourceQuotes("mail.message.search", {
    messages: [{ subject: "Forecast", preview: "Report\n**delayed**", private: "internal" }],
  }), "    Forecast — Report **delayed**");
});

test("a single lookup code must match the connector and exact outbound selector", () => {
  const ask = "What project code does Atlas report for South? Only the code.";
  const row = { outsideOrg: true, operation: "project_lookup", data: "AT4d229a", connector: "Atlas", sentArguments: { region: "South" } };
  const read = (change: object, description = "Read one project code.") =>
    exactResult(ask, "automation.connection.read", { ...row, ...change }, undefined, undefined, description);
  assert.equal(read({ operation: "postal_lookup", data: "ZIP98765" }, "Read one postal code."), undefined);
  assert.equal(read({}, ""), undefined);
  assert.equal(read({}), row.data);
  for (const change of [
    { connector: "Other" }, { failed: true }, { injectionFlagged: true }, { operation: "list" }, { data: "Error404" },
    { operation: "postal_lookup", data: "ZIP98765" }, { data: "NotFound404" }, { data: "Unauthorized401" }, { data: "ERR40312" },
    { sentArguments: { region: "North" } }, { sentArguments: { region: "South", page: 1 } }, { data: "AT4 AT5" },
  ]) assert.equal(read(change), undefined);
});

test("literal search answers require a matching query, source and safe value", () => {
  const ask = "What is the title of the first climate search result from Example? Only the title.";
  const page = { connector: "Example", outsideOrg: true, data: [{ title: "Forecast" }], sentArguments: { query: "climate" } };
  const read = (change: object, prompt = ask) => exactResult(prompt, "automation.connection.read", { ...page, ...change });
  assert.equal(read({}), "Forecast");
  assert.equal(read({ data: [{ title: "" }] }), null);
  for (const change of [
    { connector: "Another" }, { sentArguments: { query: "markets" } }, { injectionFlagged: true }, { requiresDetailReview: true },
    { data: [{ title: "[link](url)" }] }, { data: [{ title: "word\n# Heading" }] }, { failed: true }, { error: "Unavailable" },
  ]) assert.equal(read(change), undefined);
  assert.equal(read({}, ask + " Explain why."), undefined);
  const prompt = "What does the README in the org/app repository say? Show the exact contents.";
  const file = { path: "README.md", excerpt: "Hello!\n", size: 7 };
  const doc = { sourceType: "github", repository: "org/app", files: [file] };
  assert.equal(read({ data: doc }, prompt), file.excerpt);
  assert.equal(read({ data: { ...doc, files: [{ ...file, size: 8000 }] } }, prompt), undefined);
  assert.equal(read({ data: { ...doc, repository: "other/app" } }, prompt), undefined);
});

test("a single name needs one complete matching Drive result", () => {
  const prompt = "\u544a\u8bc9\u6211\u5b8c\u6574\u7684\u6587\u4ef6\u540d";
  const files = [{ name: "Rain.pdf" }];
  const read = (result: object) => exactResult(prompt, "drive.file.search", result, "Rain");
  assert.equal(read({ files }), "Rain.pdf");
  assert.equal(read({ files, next: 1 }), undefined);
  assert.equal(read({ files: [...files, ...files] }), undefined);
  assert.equal(read({ files: [{ name: "Cloud.pdf" }] }), undefined);
});

test("a prefix match requires one literal file name across the whole authorized list", () => {
  const prompt = "Which file in my Drive starts with Minutes-? Reply with the full file name.";
  const files = [{ name: "Minutes-April" }, { name: "Copy-Minutes-May" }];
  const read = (rows: unknown[], input = {}) => exactResult(prompt, "drive.file.list", rows, "Minutes-", input);
  assert.equal(read(files), "Minutes-April");
  assert.equal(read([...files, { name: "Minutes-June" }]), undefined);
  assert.equal(read([{ name: "Minutes-Folder", kind: "folder" }]), undefined);
  assert.equal(read(files, { folder: "somewhere" }), undefined);
  assert.equal(exactResult(prompt, "drive.file.search", { files }, "Minutes-", { query: "other" }), undefined);
  assert.equal(exactResult(prompt, "drive.file.search", { files, nextCursor: "more" }, "Minutes-", { query: "Minutes-" }), undefined);
});

test("one returned URL must match a complete unflagged source link rather than an outbound argument", () => {
  const page = { outsideOrg: true, data: { result: "See https://example.org/item?q=123" }, sentArguments: { query: "https://other.org/" } };
  const evidence = new Set(evidenceLinks(page));
  assert.equal(verifiedLink("Details: https://example.org/item?q=123", evidence), "https://example.org/item?q=123");
  assert.equal(verifiedLink("https://other.org/", evidence), undefined);
  assert.equal(verifiedLink("https://example.org/item", evidence), undefined);
  assert.equal(verifiedLink("https://example.org/item?q=123 https://other.org/", evidence), undefined);
  assert.deepEqual(evidenceLinks({ ...page, injectionFlagged: true }), []);
});

test("query metadata and prefixes of signed or parenthesized links are never evidence", () => {
  const query = "https://unverified.example/ask";
  const first = "https://example.org/article_(one)";
  const second = "https://example.org/report?signed=a,b,";
  const data = { citation: { sentArguments: { query } }, text: JSON.stringify({ input: query, results: [{ url: first }, { url: second }] }) };
  const sources = new Set(evidenceLinks({ outsideOrg: true, data }));
  assert.deepEqual(sources, new Set([first, second]));
  assert.equal(verifiedLink("[item](" + first + ")", sources), first);
  assert.equal(verifiedLink(second, sources), second);
  for (const value of [query, "https://example.org/article_", second.slice(0, -1)]) {
    assert.equal(verifiedLink(value, sources), undefined);
  }
});
