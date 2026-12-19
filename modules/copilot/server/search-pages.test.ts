import assert from "node:assert/strict";
import { test } from "node:test";
import { matchingPage, pageIntent } from "./search-pages.ts";

const intent = pageIntent("Find the official Atlas page about transit maps in Exa search results. Return only its exact URL.")!;
const page = { title: "Transit maps", url: "https://www.atlas.example/help/transit-maps" };
const index = { title: "Atlas resources", url: "https://atlas.example/", excerpts: [page.url] };
const read = (data: unknown) => matchingPage(intent, { data, outsideOrg: true });

test("a precise request binds the publisher and subject independently of the search query", () => {
  assert.deepEqual(intent, { publisher: "atlas", title: "transit maps", provider: "exa" });
  assert.equal(pageIntent("请查找 Atlas 官方关于地铁线路的页面，只返回网址。")?.title, "地铁线路");
  assert.equal(pageIntent("Search for transit maps and compare the results."), undefined);
  assert.equal(read({ results: [index, page] }), page.url);
  assert.equal(read({ web: { results: [{ ...page, url: "https://atlas.example/alias" }, page] } }), page.url);
  assert.equal(read("Title: Index\nURL: https://atlas.example/\n" + page.url + "\n\n---\n\nTitle: Transit maps\nURL: " + page.url), page.url);
});

test("numbered publications prefer an exact version and recognize a matching series masthead", () => {
  const title = "Atlas Map Series (AMS) 2.1";
  const subject = pageIntent("Find the official atlas.example page for " + title + ". Return only its URL.")!;
  const url = "https://atlas.example/guide/AMS21/";
  const official = { title: "Atlas https://atlas.example " + title, url };
  const match = (results: unknown[]) => matchingPage(subject, { outsideOrg: true, data: { results } });
  assert.equal(match([{ title, url: "https://atlas.example/guide/ams" }, official]), url);
  assert.equal(match([{ ...official, excerpts: ["# Atlas Map Series\n# " + title] }]), url);
  assert.equal(match([{ ...official, excerpts: ["# Another Guide\n# " + title] }]), undefined);
  for (const slug of ["AMS20", "AMS2.0", "AMS-2-0", "AMS_2_0", "AMS2%2E0", "AMS-2.0.html", "AMS2.10"]) {
    assert.equal(match([{ ...official, url: url.replace("AMS21", slug) }]), undefined);
  }
  const dotted = url.replace("AMS21", "AMS2.1");
  assert.equal(match([{ ...official, url: dotted }]), dotted);
  assert.equal(match([{ ...official, url: url + "?campaign=123" }]), undefined);
  assert.equal(match([{ ...official, title: "Atlas https://other.example " + title }]), undefined);
});

test("related pages, snippets, conflicting headings, ambiguous publishers and failures cannot resolve the request", () => {
  assert.equal(read({ results: [index], query: page }), undefined);
  assert.equal(read({ results: [page, { ...page, url: "https://atlas.org/maps" }] }), undefined);
  assert.equal(read({ results: [page, { ...page, url: "https://atlas.example/old/transit-maps" }] }), undefined);
  assert.equal(read({ results: [{ ...page, excerpts: ["# Transit maps\n# City statistics"] }] }), undefined);
  assert.equal(read({ web: { isError: true, results: [page] } }), undefined);
  for (const flag of ["truncated", "hasMore", "next", "nextCursor", "error", "failed", "isError", "injectionFlagged", "requiresDetailReview"]) {
    assert.equal(read({ results: [page], [flag]: true }), undefined);
    assert.equal(read({ results: [{ ...page, [flag]: true }] }), undefined);
    assert.equal(matchingPage(intent, { outsideOrg: true, [flag]: true, data: [page] }), undefined);
  }
  for (const url of ["https://atlas.example.other/maps", "https://atlas.example@other.test", "https://name@atlas.example", "http://atlas.example/"]) {
    assert.equal(read([{ ...page, url }]), undefined);
  }
});
