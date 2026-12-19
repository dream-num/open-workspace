import assert from "node:assert/strict";
import { test } from "node:test";
import { pageIntent, pageLookup, resolvePage, searchMeasures, supportedNumber } from "./search-pages.ts";

const matchingPage = (intent: NonNullable<ReturnType<typeof pageIntent>>, data: unknown) => resolvePage(intent, data).answer;

const intent = pageIntent("Find the official Atlas page about transit maps in Exa search results. Return only its exact URL.")!;
const page = { title: "Transit maps", url: "https://www.atlas.example/help/transit-maps" };
const index = { title: "Atlas resources", url: "https://atlas.example/", excerpts: [page.url] };
const read = (data: unknown) => matchingPage(intent, { data, outsideOrg: true });

test("a publication lookup scopes the selected operation and permits one distinct refinement", () => {
  const lookup = pageLookup(pageIntent("Search Index for RFC 1234 Air Travel on docs.example. When was it published? Give only the month and year.")!);
  const original = { query: "Air Travel", numResults: 2 };
  const first = lookup.prepare("web_search_exa", original);
  assert.deepEqual(first, { query: "site:docs.example rfc1234 publication date", numResults: 2 });
  assert.equal(lookup.prepare("other", original), original);
  assert.ok(lookup.take("index", first));
  assert.equal(lookup.refine(String(first.query)), 'site:docs.example "rfc 1234 air travel"');
  assert.equal(lookup.prepare("web_search_exa", original), original);
  assert.ok(!lookup.take("index", { query: " SITE:docs.example  rfc1234 publication date " }));
  assert.ok(lookup.take("index", original));
  assert.ok(!lookup.take("index", { query: "third" }));
  assert.ok(pageLookup(lookup).take("index", first));
});

test("article batches preserve filters and identical term sets cannot spend another lookup", () => {
  const lookup = pageLookup(pageIntent("Search Index for Transit Guide on atlas.example. According to that page, how many stops are there? Give only the number.")!);
  const original = { objective: "Count stops", search_queries: ["transit stops", "travel"], limit: 2 };
  const batch = lookup.prepare("web_search", original);
  assert.deepEqual(batch, { ...original, search_queries: ["site:atlas.example/transit/guide transit stops", "site:atlas.example/transit/guide travel"] });
  assert.ok(lookup.take("index", batch));
  assert.ok(!lookup.take("index", { objective: "Retry", search_queries: ["site:atlas.example/transit/guide travel", "site:atlas.example/transit/guide transit stops"] }));
  assert.ok(!lookup.take("index", { search_queries: ["site:atlas.example/transit/guide travel"] }));
  assert.deepEqual(original.search_queries, ["transit stops", "travel"]);
});

test("a count binds the subject, unit and affirmative statement to one publisher page", () => {
  const query = pageIntent("Search Index for Ferry Facts on atlas.example. According to that page, how many engines does Ferry have? Give only the number.")!;
  const original = { objective: "Count engines", search_queries: ["Ferry facts", "engine count"], limit: 2 };
  const lookup = pageLookup(query);
  assert.deepEqual(lookup.prepare("web_search", original), { ...original, search_queries: ["site:atlas.example/ferry/facts ferry engines"] });
  const scoped = ["site:atlas.example/ferry/facts/ engine count", "ferry engines SITE:atlas.example"];
  assert.deepEqual(lookup.prepare("web_search", { ...original, search_queries: scoped }), lookup.prepare("web_search", original));
  const restricted = { ...original, search_queries: ["engine count site:atlas.example/archive"] };
  assert.deepEqual(lookup.prepare("web_search", restricted), restricted);
  const doc = { url: "https://atlas.example/ferry/facts", title: "Ferry: Facts - Atlas" };
  const find = (...excerpts: string[]) => resolvePage(query, { outsideOrg: true, data: [{ ...doc, excerpts }] });
  assert.equal(find("Ferry has two small engines.").answer, "2");
  assert.equal(find("In service. Ferry has 12 engines.").answer, "12");
  assert.equal(find("Ferry has two engines, [North](https://atlas.example/7) and [South](https://atlas.example/9).").answer, "2");
  assert.equal(find("Ferry has three engines, North, South and West.").answer, "3");
  assert.equal(find("Ferry has two engines, North and South, which share a shaft.").answer, "2");
  for (const phrase of ["Ferry has two engines per side.", "Ferry has two engines fewer than Lake.", "Ferry has two engines? No.",
    "Ferry has two engines and two more engines.", "Ferry has two engines", "Another ferry has two engines.", "Ferry has two motors and 7 boats.", "Ferry has 2,000 engines.",
    "Ferry has two hundred engines.", "Ferry has 2.5 engines.", "Ferry has three boats. Other has two engines."]) {
    assert.equal(find(phrase).answer, undefined);
    assert.ok(find(phrase).retry);
  }
  assert.equal(find("Ferry has two engines.", "Ferry has three engines.").answer, undefined);
  assert.equal(find("Ferry has two small engines. Ferry has one large engine.").answer, undefined);
  assert.equal(find("Ferry has two small engines.", "Ferry has two large engines.").answer, undefined);
  assert.equal(find("Ferry has two engines, North and South.", "Ferry has two engines, East and West.").answer, undefined);
  assert.equal(resolvePage(query, { outsideOrg: true, data: [{ ...doc, url: doc.url + "?q=1", excerpts: ["Ferry has two engines."] }] }).answer, undefined);
});

test("lookup measures separate repeated queries, fresh terms, exhaustion and final verified results", () => {
  const counts = searchMeasures();
  const first = pageLookup(intent, counts);
  assert.ok(first.take("search", { search_queries: ["private subject"] }));
  assert.ok(!first.take("search", { search_queries: ["Private   SUBJECT"] }));
  const refined = first.prepare("web_search", { search_queries: ["private subject", "fresh"] });
  assert.deepEqual(refined, { search_queries: ["fresh"] });
  assert.ok(first.take("search", refined));
  assert.ok(!first.take("search", { query: "more" }));
  first.finish(false);
  const second = pageLookup(intent, counts);
  assert.ok(second.take("search", { query: "private subject" }));
  second.finish(true);
  assert.deepEqual(counts, {
    search_page_runs_total: 2, search_evidence_hits_total: 1, search_evidence_misses_total: 1,
    search_initial_hits_total: 1, search_refinements_total: 1, search_duplicates_blocked_total: 1,
    search_budget_blocked_total: 1, search_terms_pruned_total: 1,
  });
  assert.ok(!JSON.stringify(counts).includes("private"));
});

test("a named reference needs a matching code in the path, heading and body", () => {
  const reference = pageIntent("Using Index, look up the HTTP Gone status reference on atlas.example. What is its three-digit status code? Return only the digits.")!;
  assert.equal(reference.provider, "index");
  const row = { url: "https://atlas.example/status/410", title: "410 Gone - HTTP", excerpts: ["410 Gone means the resource was removed."] };
  const find = (...results: typeof row[]) => resolvePage(reference, { outsideOrg: true, data: results }).answer;
  assert.equal(find(row), "410");
  const found = pageIntent("Using Index, look up the HTTP Found status reference on atlas.example. What is its three-digit status code? Return only the digits.")!;
  const missing = { url: "https://atlas.example/status/404", title: "404 Not Found - HTTP", excerpts: ["404 Not Found"] };
  const redirect = { url: "https://atlas.example/status/302", title: "302 Found - HTTP", excerpts: ["302 Found"] };
  assert.deepEqual(resolvePage(found, { outsideOrg: true, data: [missing, redirect] }), { answer: "302" });
  assert.equal(resolvePage(found, { outsideOrg: true, data: [missing] }).answer, undefined);
  assert.equal(find({ ...row, title: "410 Other - HTTP" }), undefined);
  assert.equal(find({ ...row, url: "https://atlas.example/status/400" }), undefined);
  assert.equal(find({ ...row, excerpts: ["URL: " + row.url] }), undefined);
  assert.equal(find(row, { url: "https://atlas.example/status/411", title: "411 Gone - HTTP", excerpts: ["411 Gone"] }), undefined);
});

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

test("a dirty publication link supplies only a bounded search term for a fresh authorized lookup", () => {
  const query = pageIntent("Look up the official docs.example page for Paper 8 via Index. Return only its URL.")!;
  const record = { title: "Paper 8", url: "https://docs.example/private/paper-0008?track=private" };
  const search = (result: typeof record) => resolvePage(query, { outsideOrg: true, data: [result] });
  assert.deepEqual(search(record), { retry: '"docs.example/paper-0008"' });
  assert.deepEqual(search({ ...record, title: "Paper 9" }), {});
  assert.deepEqual(search({ ...record, url: "https://other.example/paper-0008?tracking" }), {});
});

test("a numeric answer requires evidence from the named page, not a nearby result", () => {
  const query = pageIntent("Search Index for the Transit Guide page on atlas.example. According to that page, how many stops are there? Give only the number.")!;
  const page = { title: "Transit Guide - Atlas", url: "https://atlas.example/transit/guide", excerpts: ["Two stops. Journey time 19.9 minutes."] };
  const find = (...results: unknown[]) => resolvePage(query, { outsideOrg: true, data: { results } });
  const other = { ...page, title: "Bus Guide", excerpts: ["3 stops."] };
  assert.equal(find(other).article, undefined);
  assert.equal(find({ ...page, url: page.url + "?campaign=5" }).article, undefined);
  assert.equal(find(page, { ...page, url: page.url + "/old" }).article, undefined);
  const evidence = find(page, other).article!.excerpts;
  assert.equal(supportedNumber("2", ["Total change \u22122"]), undefined);
  assert.equal(supportedNumber("5", ["5\u202f000 tickets"]), undefined);
  assert.equal(supportedNumber("42", ["[more](https://atlas.example/article/42/)"]), undefined);
  assert.equal(supportedNumber("2", evidence), "2");
  assert.equal(supportedNumber("19.9", evidence), "19.9");
  for (const answer of ["9", "9.9", "3", "19", "two", "2 or 3"]) assert.equal(supportedNumber(answer, evidence), undefined);
});

test("publication dates require the numbered document, publisher and an unambiguous header", () => {
  const query = pageIntent("Search Index for RFC 1234 Air Travel on docs.example. What month and year was it published? Return only the English month and year.")!;
  const doc = { title: "RFC 1234: Air Travel | Site", url: "https://docs.example/info/rfc1234", excerpts: ["# RFC 1234: Air Travel\n- May 1999.\nAbstract\nJune 2021"] };
  const find = (...results: unknown[]) => resolvePage(query, { outsideOrg: true, data: { results } }).answer;
  assert.equal(find(doc), "May 1999");
  for (const line of ["Date updated", "Crawled", "Revised", "# Unrelated", "Updated:"]) {
    assert.equal(find({ ...doc, excerpts: ["# RFC 1234: Air Travel\n" + line + "\nMay 1999"] }), undefined);
    assert.equal(find({ ...doc, excerpts: ["RFC 1234\n" + line + "\nPublished: May 1999"] }), undefined);
  }
  assert.equal(find({ ...doc, excerpts: ["RFC 4321\nPublished: March 2010"] }), undefined);
  assert.equal(find({ ...doc, excerpts: ["RFC 1234\n\n* Air travel\n\n* May 1999."] }), "May 1999");
  assert.equal(find({ ...doc, excerpts: ["| RFC: | 1234 |\n| Published: | May 1999 |"] }), "May 1999");
  assert.equal(find({ ...doc, url: "https://docs.example/info/std23" }), undefined);
  assert.equal(find({ ...doc, title: "Index of standards" }), undefined);
  assert.equal(find({ ...doc, url: "https://docs.example/info/rfc1235" }), undefined);
  assert.equal(find({ ...doc, excerpts: ["References\nPublished: May 1999"] }), undefined);
  assert.equal(find({ ...doc, excerpts: ["Date updated\nMay 1999"] }), undefined);
  assert.equal(find(doc, { ...doc, excerpts: ["RFC 1234\nPublished: May 2000"] }), undefined);
  assert.equal(find({ ...doc, injectionFlagged: true }), undefined);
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
