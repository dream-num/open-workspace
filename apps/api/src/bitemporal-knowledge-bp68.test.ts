import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type BitemporalFact,
  type ConflictListResult,
  type ConflictResolveResult,
  type FactHistoryResult,
  type FactsListResult,
  type KnowledgeAnswer,
  type KnowledgeConflict,
  type KnowledgeSearchPage,
} from "@open-workspace/core/knowledge";
import { getSimulatedCompany, SIMULATED_COMPANY } from "@open-workspace/core/simulated-company";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { workspaceMigrations } from "@open-workspace/database/schema";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP68 — Supplementary Requirement U: Bitemporal Knowledge (U.1 – U.8, ADR 0081).
 * Proves all 5 acceptance scenarios plus U.7 lossless migration and U.8 consumers
 * on BOTH SQLite and PostgreSQL, over BOTH HTTP and MCP:
 *   1. Price policy changed on 1 Oct answers with old policy for asOf 30 Sep and new policy for today,
 *      with historical passage version search and explicit purged-version notice.
 *   2. Fact corrected on 5 Nov returns earlier value for knownAt 4 Nov and corrected value after,
 *      with knowledge.fact.history showing both versions and their record intervals.
 *   3. Two contracts stating different effective dates raise ONE conflict (knowledge.conflict.raised)
 *      routed to the KG3 entity type owner with P2 attention; answers cite BOTH values & sources until resolved.
 *   4. A person removed from a folder receives ZERO facts/passages for ANY asOf, knownAt, or knowledge.fact.history.
 *   5. An erased person's facts are physically removed from EVERY version with a content-free audit entry,
 *      AND migrating pre-685 facts through 685–687 preserves every row losslessly on SQLite & PostgreSQL.
 */

const MODEL = "gpt-4.1";

async function startModelStub(t: TestContext) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => { child.kill(); });
  const port = await new Promise<number>((resolve) =>
    createInterface({ input: child.stdout }).once("line", (line) => resolve(JSON.parse(line).port)),
  );
  const base = `http://127.0.0.1:${port}`;
  return {
    address: `${base}/v1`,
    async asked() {
      const entries = (await (await fetch(`${base}/stub/requests`)).json()) as {
        path: string;
        messages: { role: string; content: string }[];
      }[];
      return entries
        .filter((e) => e.path === "/v1/chat/completions")
        .map((e) => ({
          system: String(e.messages.find((m) => m.role === "system")?.content ?? ""),
          user: String(e.messages.find((m) => m.role === "user")?.content ?? ""),
        }));
    },
    async says(answer: object) {
      const res = await fetch(`${base}/stub/script`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, responses: [{ text: JSON.stringify(answer) }] }),
      });
      assert.equal(res.status, 200);
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP68 U.1–U.8 all 5 bitemporal knowledge acceptance scenarios over HTTP & MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    // Injectable workspace clock so every record-time boundary (Sep 15 -> Oct 1 -> Nov 1 -> Nov 5 -> Nov 10) is exact.
    let currentNow = Date.UTC(2026, 8, 15, 10, 0, 0);
    const dbUrl = pg ? await pg.database() : undefined;

    const { database, person, capability, mcp, app, server } = await accountsServer(
      t,
      {
        WORKSPACE_MODULES:
          "organization,authorization,admin,files,drive,office,exchange,models,knowledge,contacts,notifications,copilot",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
        WORKSPACE_TESTING: "1",
        ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: dbUrl! } : {}),
      },
      undefined,
      { clock: () => currentNow },
    );

    const ada = await person("ada", "owner");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const dave = await person("dave", "member");
    await database.accounts.addAdministrator("ada@example.com", currentNow);
    await database.accounts.claimAdministrator("ada@example.com", "ada");

    // Create MCP bearer tokens for Ada and Bob (read + write so MCP tests both reads & mutations).
    const adaMcp = (await app("Ada Bitemporal MCP", ada, "read write")).headers;
    const bobMcp = (await app("Bob Bitemporal MCP", bob, "read")).headers;

    const call = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada): Promise<T> => {
      const res = await capability(id, input, actor);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };
    const replaceCommitted = async (
      ref: { workspace: string; type: string; id: string },
      payload: Parameters<typeof database.knowledge.replace>[2],
    ) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (await database.knowledge.replace(ref, await database.knowledge.begin(ref), payload)) return;
        await wait(50);
      }
      assert.fail(`replaceCommitted failed after retries for ${ref.id}`);
    };

    const mcpCall = async <T = Record<string, unknown>>(name: string, args: object, actor: Headers = adaMcp): Promise<T> => {
      const res = await mcp("tools/call", { name, arguments: args }, actor);
      assert.equal(res.status, 200, `MCP ${name} HTTP ${res.status}: ${JSON.stringify(res.body)}`);
      const result = (res.body as { result?: { isError?: boolean; content?: { text?: string }[] } }).result;
      assert.ok(result && !result.isError, `MCP ${name} error: ${JSON.stringify(res.body)}`);
      return JSON.parse(result.content?.[0]?.text ?? "{}") as T;
    };

    // Configure model stub for knowledge.answer.
    const stub = await startModelStub(t);
    const { id: connection } = await call<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      address: stub.address,
      name: "Bitemporal Stub",
      private: false,
      key: "stub-key-for-tests",
    });
    assert.equal((await call<{ ok: boolean }>("models.connection.test", { id: connection })).ok, true);
    await call("models.use.update", { use: "knowledge.answer", expectedVersion: 0, model: { connection, model: MODEL }, fallbacks: [] });
    await call("models.feature.enable", { feature: "knowledge.answers", expectedVersion: 0 });

    const waitIndexed = async (query: string, minPassages: number, actor: Headers = ada) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const page = await call<KnowledgeSearchPage>("knowledge.search", { query }, actor);
        if (page.passages.length >= minPassages) return page;
        assert.ok(Date.now() < deadline, `Timed out waiting for "${query}" (${page.passages.length}/${minPassages})`);
        await wait(75);
      }
    };

    // =========================================================================
    // SCENARIO 1 (U.1, U.2, U.3): Price policy changed on 1 October 2026
    // + historical document passage versions + purged version notice
    // =========================================================================
    const policyQ3 = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "PricePolicy-Q3",
      text: "AuroraEnterprise price policy is $40 per seat effective 1 January 2026.",
    });
    const policyQ4 = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "PricePolicy-Q4",
      text: "AuroraEnterprise price policy is $55 per seat effective 1 October 2026.",
    });
    await call("drive.access.grant", { id: policyQ3.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    await call("drive.access.grant", { id: policyQ4.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    await waitIndexed("AuroraEnterprise", 2, bob);

    const policySubject = { type: "Topic", id: "policy:aurora-enterprise-pricing", name: "AuroraEnterprise pricing" };
    // Record Q3 policy on Sep 15 — validFrom auto-derived from explicit text "effective 1 January 2026" (U.2)!
    const recQ3 = await call<{ fact: BitemporalFact }>("knowledge.fact.record", {
      factKey: "Policy:aurora-enterprise:pricePerSeat",
      subject: policySubject,
      predicate: "pricePerSeat",
      value: "$40 per seat",
      source: { workspace: "default", type: "drive.file", id: policyQ3.id },
      text: "AuroraEnterprise price policy is $40 per seat effective 1 January 2026.",
      extracted: true,
      confidence: 0.96,
      mode: "assert",
    });
    assert.equal(recQ3.fact.validFrom, Date.UTC(2026, 0, 1));
    assert.equal(recQ3.fact.validTo, null);
    assert.equal(recQ3.fact.extracted, true);
    assert.equal(recQ3.fact.confidence, 0.96);

    // Advance clock to Oct 1 and supersede valid time with Q4 policy ($55/seat effective 1 October 2026).
    currentNow = Date.UTC(2026, 9, 1, 9, 0, 0);
    const recQ4 = await call<{ fact: BitemporalFact }>("knowledge.fact.record", {
      factKey: "Policy:aurora-enterprise:pricePerSeat",
      subject: policySubject,
      predicate: "pricePerSeat",
      value: "$55 per seat",
      source: { workspace: "default", type: "drive.file", id: policyQ4.id },
      text: "AuroraEnterprise price policy is $55 per seat effective 1 October 2026.",
      extracted: true,
      confidence: 0.99,
      mode: "supersede_valid",
    });
    assert.equal(recQ4.fact.validFrom, Date.UTC(2026, 9, 1));
    assert.equal(recQ4.fact.validTo, null);

    // Advance clock to "today" (Nov 10).
    currentNow = Date.UTC(2026, 10, 10, 12, 0, 0);

    // Query asOf 2026-09-30 (HTTP & MCP) -> returns old $40 policy with PricePolicy-Q3 source.
    const factsSep30 = await call<FactsListResult>("knowledge.facts.list", {
      factKey: "Policy:aurora-enterprise:pricePerSeat",
      asOf: "2026-09-30",
    }, bob);
    assert.equal(factsSep30.facts.length, 1);
    assert.equal(factsSep30.facts[0].value, "$40 per seat");
    assert.equal(factsSep30.facts[0].sources[0].resource.id, policyQ3.id);

    const factsTodayMcp = await mcpCall<FactsListResult>("knowledge_facts_list", {
      factKey: "Policy:aurora-enterprise:pricePerSeat",
    }, bobMcp);
    assert.equal(factsTodayMcp.facts.length, 1);
    assert.equal(factsTodayMcp.facts[0].value, "$55 per seat");
    assert.equal(factsTodayMcp.facts[0].sources[0].resource.id, policyQ4.id);

    // Ask knowledge.answer for asOf 2026-09-30 vs today -> model receives the exact temporal facts & sources!
    await stub.says({ found: true, answer: "As of 30 September 2026, AuroraEnterprise pricing was $40 per seat.", used: [1] });
    const answerSep30 = await call<KnowledgeAnswer>("knowledge.answer", {
      question: "What is the AuroraEnterprise pricePerSeat policy?",
      asOf: "2026-09-30",
    }, bob);
    assert.equal(answerSep30.found, true);
    assert.match(answerSep30.answer ?? "", /\$40/);
    assert.ok(answerSep30.sources.some((s) => s.resource.id === policyQ3.id));
    const sepPrompt = (await stub.asked()).at(-1)!;
    assert.match(sepPrompt.user, /\$40 per seat/);

    await stub.says({ found: true, answer: "Today AuroraEnterprise pricing is $55 per seat.", used: [1] });
    const answerToday = await call<KnowledgeAnswer>("knowledge.answer", {
      question: "What is the AuroraEnterprise pricePerSeat policy?",
    }, bob);
    assert.equal(answerToday.found, true);
    assert.match(answerToday.answer ?? "", /\$55/);
    assert.ok(answerToday.sources.some((s) => s.resource.id === policyQ4.id));

    // Historical document passage versions & purged version notice (U.1 / U.3 / U.4):
    currentNow = Date.UTC(2026, 8, 10, 10, 0, 0);
    const handbook = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "DiscountHandbook",
      text: "CobaltHandbook LegacyDiscount40 applies in Q3.",
    });
    await call("drive.access.grant", { id: handbook.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    await waitIndexed("LegacyDiscount40", 1, bob);

    // Snapshot explicit Drive file_versions v1 so retention tracks v1 vs v2.
    const v1Id = `fv-v1-${handbook.id}`;
    const v2Id = `fv-v2-${handbook.id}`;
    await database.files.putFileVersion("default", {
      id: v1Id,
      fileId: handbook.id,
      versionNumber: 1,
      contentRevision: 1,
      createdBy: "ada",
      createdAt: currentNow,
    });

    // Re-index v1 with its explicit version ID, then update on Oct 1 to v2 with new text!
    const handbookRef = { workspace: "default", type: "drive.file", id: handbook.id };
    const knowledgeRepo = database.knowledge;
    await knowledgeRepo.replace(handbookRef, await knowledgeRepo.begin(handbookRef), {
      resource: handbookRef,
      module: "drive",
      places: [],
      passages: [{
        passage: {
          id: `hb-v1-${handbook.id}`,
          resource: handbookRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: v1Id,
          language: "en",
          updatedAt: Date.UTC(2026, 8, 10, 10, 0, 0),
          text: "CobaltHandbook LegacyDiscount40 applies in Q3.",
        },
        words: ["cobalthandbook", "legacydiscount40", "applies", "q3"],
      }],
      documentVersion: v1Id,
      recordedAt: Date.UTC(2026, 8, 10, 10, 0, 0),
    });

    currentNow = Date.UTC(2026, 9, 1, 10, 0, 0);
    await database.files.putFileVersion("default", {
      id: v2Id,
      fileId: handbook.id,
      versionNumber: 2,
      contentRevision: 2,
      createdBy: "ada",
      createdAt: currentNow,
    });
    await knowledgeRepo.replace(handbookRef, await knowledgeRepo.begin(handbookRef), {
      resource: handbookRef,
      module: "drive",
      places: [],
      passages: [{
        passage: {
          id: `hb-v2-${handbook.id}`,
          resource: handbookRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: v2Id,
          language: "en",
          updatedAt: Date.UTC(2026, 9, 1, 10, 0, 0),
          text: "CobaltHandbook ModernDiscount55 applies in Q4.",
        },
        words: ["cobalthandbook", "moderndiscount55", "applies", "q4"],
      }],
      documentVersion: v2Id,
      recordedAt: Date.UTC(2026, 9, 1, 10, 0, 0),
    });

    // While v1 is still retained in Drive file_versions, asOf 2026-09-20 finds v1!
    currentNow = Date.UTC(2026, 10, 10, 12, 0, 0);
    const histFound = await call<KnowledgeSearchPage>("knowledge.search", {
      query: "LegacyDiscount40",
      asOf: "2026-09-20",
    }, bob);
    assert.equal(histFound.passages.length, 1);
    assert.match(histFound.passages[0].text, /LegacyDiscount40/);

    // Now purge v1 from version retention (scrubbing historical version passages while keeping v2).
    const purgedCount = await database.knowledge.purgePassageVersion!("default", handbookRef, v1Id, currentNow);
    assert.ok(purgedCount >= 1);
    const purgedSearch = await call<KnowledgeSearchPage>("knowledge.search", {
      query: "CobaltHandbook",
      asOf: "2026-09-20",
    }, bob);
    assert.equal(purgedSearch.passages.length, 0);
    assert.ok(
      purgedSearch.missingHistoricalVersions?.some((m) => m.resource.id === handbook.id && /no longer retained/i.test(m.reason)),
      `Expected missingHistoricalVersions notice, got: ${JSON.stringify(purgedSearch)}`,
    );

    // Unrelated query at the same `asOf` date must NOT be hijacked by the purged handbook (Finding #8).
    const unrelatedAsOf = await call<KnowledgeSearchPage>("knowledge.search", {
      query: "CompletelyUnrelatedQueryWord999",
      asOf: "2026-09-20",
    }, bob);
    assert.equal(unrelatedAsOf.missingHistoricalVersions, undefined);

    // knowledge.answer must explicitly report the version is no longer retained — NEVER silently substitute v2!
    const purgedAnswer = await call<KnowledgeAnswer>("knowledge.answer", {
      question: "What did CobaltHandbook say?",
      asOf: "2026-09-20",
    }, bob);
    assert.equal(purgedAnswer.found, false);
    assert.match(purgedAnswer.answer ?? "", /no longer retained/i);
    assert.ok(purgedAnswer.missingHistoricalVersions?.some((m) => m.resource.id === handbook.id));

    // =========================================================================
    // SCENARIO 2 (U.1, U.3): Fact corrected on 5 November 2026
    // =========================================================================
    currentNow = Date.UTC(2026, 10, 1, 9, 0, 0); // 2026-11-01
    const budgetDoc = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "ApolloBudget",
      text: "Project Apollo Q4 budget estimate.",
    });
    await call("drive.access.grant", { id: budgetDoc.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    const budgetFactKey = "Project:apollo:q4Budget";
    const v1Budget = await call<{ fact: BitemporalFact }>("knowledge.fact.record", {
      factKey: budgetFactKey,
      subject: { type: "Project", id: "proj-apollo", name: "Apollo Northwind" },
      predicate: "q4Budget",
      value: "$120,000",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      validFrom: "2026-10-01",
      mode: "assert",
    });

    // Correct on 5 November 2026 without overwriting history!
    currentNow = Date.UTC(2026, 10, 5, 14, 0, 0); // 2026-11-05
    const v2Budget = await call<{ fact: BitemporalFact }>("knowledge.fact.record", {
      factKey: budgetFactKey,
      subject: { type: "Project", id: "proj-apollo", name: "Apollo Southwind" },
      predicate: "q4Budget",
      value: "$150,000",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      validFrom: "2026-10-01",
      mode: "correct",
    });
    assert.notEqual(v1Budget.fact.id, v2Budget.fact.id);

    currentNow = Date.UTC(2026, 10, 10, 12, 0, 0); // 2026-11-10
    const knownNov4 = await call<FactsListResult>("knowledge.facts.list", {
      factKey: budgetFactKey,
      knownAt: "2026-11-04",
    }, bob);
    assert.equal(knownNov4.facts.length, 1);
    assert.equal(knownNov4.facts[0].value, "$120,000");

    const knownNov6 = await call<FactsListResult>("knowledge.facts.list", {
      factKey: budgetFactKey,
      knownAt: "2026-11-06",
    }, bob);
    assert.equal(knownNov6.facts.length, 1);
    assert.equal(knownNov6.facts[0].value, "$150,000");

    // Neither label occurs in the opaque key, predicate, value or document title.
    const byLabel = async (query: string, knownAt: string, actor = bob) =>
      (await call<FactsListResult>("knowledge.facts.list", { query, asOf: "2026-10-15", knownAt }, actor)).facts.map(fact => fact.value);
    assert.deepEqual(await byLabel("Northwind", "2026-11-04"), ["$120,000"]);
    assert.deepEqual(await byLabel("Southwind", "2026-11-04"), []);
    assert.deepEqual(await byLabel("Northwind", "2026-11-06"), []);
    assert.deepEqual(await byLabel("Southwind", "2026-11-06"), ["$150,000"]);
    assert.deepEqual(await byLabel("Southwind", "2026-11-06", carol), []);

    // knowledge.fact.history over BOTH HTTP and MCP returns both versions with exact record intervals!
    const historyHttp = await call<FactHistoryResult>("knowledge.fact.history", { factKey: budgetFactKey }, bob);
    const historyMcp = await mcpCall<FactHistoryResult>("knowledge_fact_history", { factKey: budgetFactKey }, bobMcp);
    assert.equal(historyHttp.versions.length, 2);
    assert.deepEqual(historyMcp.versions.map((v) => v.id), historyHttp.versions.map((v) => v.id));
    assert.equal(historyHttp.versions[0].value, "$120,000");
    assert.equal(historyHttp.versions[0].recordedAt, Date.UTC(2026, 10, 1, 9, 0, 0));
    assert.equal(historyHttp.versions[0].supersededAt, Date.UTC(2026, 10, 5, 14, 0, 0));
    assert.equal(historyHttp.versions[1].value, "$150,000");
    assert.equal(historyHttp.versions[1].recordedAt, Date.UTC(2026, 10, 5, 14, 0, 0));
    assert.equal(historyHttp.versions[1].supersededAt, null);

    // =========================================================================
    // SCENARIO 3 (U.5): Two contracts disagree -> ONE conflict for KG3 owner
    // + P2 attention + dual citation in answers until owner resolves
    // =========================================================================
    // Publish KG3 org.Contract entity type owned by Carol (non-admin member!).
    const mappingDraft = await call<{ revision: number }>("knowledge.ontology.change", {
      action: "draft",
      expectedWorkspace: "default",
      expectedRevision: 0,
      mappings: [
        {
          id: "org.Contract",
          kind: "type",
          source: "Document",
          description: "Customer commercial agreement",
          ownerId: "carol",
        },
      ],
    });
    await call("knowledge.ontology.change", {
      action: "publish",
      expectedWorkspace: "default",
      expectedRevision: mappingDraft.revision,
    });

    const contractA = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "GlobexContract-Signed",
      text: "GlobexRenewal effectiveDate is 2026-11-01 per signed Master Agreement.",
    });
    const contractB = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "GlobexContract-Addendum",
      text: "GlobexRenewal effectiveDate is 2026-12-01 per Q4 Addendum.",
    });
    for (const id of [contractA.id, contractB.id]) {
      await call("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" });
      await call("drive.access.grant", { id, subject: { kind: "user", id: "carol" }, role: "viewer" });
    }
    await waitIndexed("GlobexRenewal", 2, bob);

    const conflictFactKey = "org.Contract:globex-renewal:effectiveDate";
    const c1 = await call<{ fact: BitemporalFact; conflict?: KnowledgeConflict }>("knowledge.fact.record", {
      factKey: conflictFactKey,
      subject: { type: "org.Contract", id: "contract-globex", name: "GlobexRenewal" },
      predicate: "effectiveDate",
      value: "2026-11-01",
      source: { workspace: "default", type: "drive.file", id: contractA.id },
      validFrom: "2026-10-01",
      mode: "assert",
    });
    assert.equal(c1.conflict, undefined);

    const c2 = await call<{ fact: BitemporalFact; conflict?: KnowledgeConflict }>("knowledge.fact.record", {
      factKey: conflictFactKey,
      subject: { type: "org.Contract", id: "contract-globex", name: "GlobexRenewal" },
      predicate: "effectiveDate",
      value: "2026-12-01",
      source: { workspace: "default", type: "drive.file", id: contractB.id },
      validFrom: "2026-10-15",
      mode: "assert",
    });
    assert.ok(c2.conflict, "Expected conflict to be raised when two distinct contracts disagree");
    assert.equal(c2.conflict.status, "open");
    assert.equal(c2.conflict.assignedToOwnerId, "carol");
    assert.equal(c2.conflict.facts.length, 2);

    // Verify open conflicts list & P2 attention item delivered to Carol!
    const openConflicts = await call<ConflictListResult>("knowledge.conflict.list", { status: "open" }, carol);
    const globexConflict = openConflicts.conflicts.find((c) => c.id === c2.conflict!.id);
    assert.ok(globexConflict, "Carol (KG3 type owner) should see the open conflict");
    assert.equal(globexConflict.assignedToOwnerId, "carol");
    assert.deepEqual(globexConflict.facts.map((f) => f.value).sort(), ["2026-11-01", "2026-12-01"]);

    const carolAttention = await call<{ items: { kind: string; level: string; title?: string; body?: string; actions?: { label?: string; capability: string; input?: Record<string, unknown> }[] }[] }>("notifications.attention.list", {}, carol);
    const conflictAttention = carolAttention.items.find((item) => item.kind === "knowledge.conflict" && item.level === "P2");
    assert.ok(conflictAttention, `Expected P2 knowledge.conflict attention item for Carol, got: ${JSON.stringify(carolAttention.items)}`);
    assert.ok(
      conflictAttention.actions?.length && conflictAttention.actions.every((a) => a.capability === "knowledge.conflict.resolve" && typeof a.input?.winningFactId === "string"),
      `Expected valid candidate-specific winningFactId actions, got: ${JSON.stringify(conflictAttention.actions)}`,
    );
    assert.deepEqual(
      conflictAttention.actions!.map((a) => a.label),
      conflictAttention.actions!.map((_, idx) => `Accept option ${idx + 1}`),
      "P2 conflict attention action labels must be strictly content-free",
    );
    assert.equal(JSON.stringify(conflictAttention).includes("2026-11-01"), false, "Attention item must never embed fact values");
    assert.equal(JSON.stringify(conflictAttention).includes("2026-12-01"), false, "Attention item must never embed fact values");

    // Answer & search cite BOTH conflicting values and sources until resolved!
    await stub.says({
      found: true,
      answer: "Conflicting sources report GlobexRenewal effectiveDate as 2026-11-01 and 2026-12-01.",
      used: [1, 2],
    });
    const conflictAnswer = await call<KnowledgeAnswer>("knowledge.answer", {
      question: "What is the GlobexRenewal effectiveDate?",
    }, bob);
    assert.equal(conflictAnswer.found, true);
    assert.equal(conflictAnswer.inConflict, true);
    assert.ok((conflictAnswer.conflictingFacts?.length ?? 0) >= 2);
    assert.deepEqual(
      conflictAnswer.conflictingFacts!.map((f) => f.value).sort(),
      ["2026-11-01", "2026-12-01"],
    );
    const conflictPrompt = (await stub.asked()).at(-1)!;
    assert.match(conflictPrompt.user, /2026-11-01/);
    assert.match(conflictPrompt.user, /2026-12-01/);

    // Bob (not type owner, not admin) cannot resolve; Carol (KG3 type owner) CAN resolve!
    const bobResolve = await capability("knowledge.conflict.resolve", { id: globexConflict.id, winningFactId: c2.fact.id }, bob);
    assert.equal(bobResolve.status, 403);

    const resolved = await call<ConflictResolveResult>("knowledge.conflict.resolve", {
      id: globexConflict.id,
      winningFactId: c2.fact.id,
      note: "Q4 Addendum signed after master agreement controls effective date.",
    }, carol);
    assert.equal(resolved.conflict.status, "resolved");
    assert.equal(resolved.conflict.resolvedWinningFactId, c2.fact.id);
    assert.equal(resolved.conflict.resolvedBy, "carol");

    // After resolution, open conflicts are gone, active facts return only winning value, and history keeps both!
    const afterOpen = await call<ConflictListResult>("knowledge.conflict.list", { status: "open" }, carol);
    assert.equal(afterOpen.conflicts.some((c) => c.id === globexConflict.id), false);
    const activeGlobex = await call<FactsListResult>("knowledge.facts.list", { factKey: conflictFactKey }, bob);
    assert.equal(activeGlobex.facts.length, 1);
    assert.equal(activeGlobex.facts[0].value, "2026-12-01");
    assert.equal(activeGlobex.facts[0].inConflict, false);
    const globexHistory = await call<FactHistoryResult>("knowledge.fact.history", { factKey: conflictFactKey }, bob);
    assert.equal(globexHistory.versions.length, 2);

    // Verify events knowledge.conflict.raised and knowledge.conflict.resolved were published in outbox!
    const outbox = await database.work.outbox.list({ workspace: "default", limit: 500 });
    assert.ok(outbox.some((e) => e.type === "knowledge.conflict.raised" && e.subject === globexConflict.id));
    assert.ok(outbox.some((e) => e.type === "knowledge.conflict.resolved" && e.subject === globexConflict.id));

    // =========================================================================
    // SCENARIO 4 (U.4 & ADR 0081): Person removed from folder gets ZERO past facts
    // =========================================================================
    currentNow = Date.UTC(2026, 8, 20, 10, 0, 0);
    const secretFolder = await call<{ id: string }>("drive.folder.create", { name: "RestrictedSepFolder" });
    const secretDoc = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "SecretSepMemo",
      folder: secretFolder.id,
      text: "ZephyrConfidential acquisition target valuation is $900M.",
    });
    await call("drive.access.grant", { id: secretFolder.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    await waitIndexed("ZephyrConfidential", 1, bob);

    const secretFactKey = "Project:zephyr:valuation";
    await call("knowledge.fact.record", {
      factKey: secretFactKey,
      subject: { type: "Project", id: "proj-zephyr", name: "ZephyrConfidential" },
      predicate: "valuation",
      value: "$900M",
      source: { workspace: "default", type: "drive.file", id: secretDoc.id },
      validFrom: "2026-09-01",
      mode: "assert",
    });

    // In September, Bob CAN read the fact and its history.
    assert.equal((await call<FactsListResult>("knowledge.facts.list", { factKey: secretFactKey, asOf: "2026-09-30" }, bob)).facts.length, 1);
    assert.equal((await call<FactHistoryResult>("knowledge.fact.history", { factKey: secretFactKey }, bob)).versions.length, 1);

    // In November, remove Bob from the folder!
    currentNow = Date.UTC(2026, 10, 10, 12, 0, 0);
    await call("drive.access.revoke", { id: secretFolder.id, subject: { kind: "user", id: "bob" } });

    // Bob MUST receive ZERO facts/passages/history for ANY asOf, knownAt, search, answer, or fact.history (HTTP & MCP)!
    assert.deepEqual((await call<FactsListResult>("knowledge.facts.list", { factKey: secretFactKey, asOf: "2026-09-30" }, bob)).facts, []);
    assert.deepEqual((await call<FactsListResult>("knowledge.facts.list", { factKey: secretFactKey, knownAt: "2026-09-30" }, bob)).facts, []);
    assert.deepEqual((await call<FactHistoryResult>("knowledge.fact.history", { factKey: secretFactKey }, bob)).versions, []);
    assert.deepEqual((await mcpCall<FactHistoryResult>("knowledge_fact_history", { factKey: secretFactKey }, bobMcp)).versions, []);
    assert.deepEqual((await call<KnowledgeSearchPage>("knowledge.search", { query: "ZephyrConfidential", asOf: "2026-09-30" }, bob)).passages, []);

    const beforeAskedCount = (await stub.asked()).length;
    const bobSecretAnswer = await call<KnowledgeAnswer>("knowledge.answer", {
      question: "What was the ZephyrConfidential valuation?",
      asOf: "2026-09-30",
    }, bob);
    assert.equal(bobSecretAnswer.found, false);
    assert.equal(bobSecretAnswer.sources.length, 0);
    assert.equal((await stub.asked()).length, beforeAskedCount, "Model must NOT be called for revoked secret content");

    // =========================================================================
    // SCENARIO 5 (U.6 & U.8): Erasure wins over history + M.9 / N.6 / M.4 consumers
    // =========================================================================
    const daveDoc = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "DaveOnboarding",
      text: "Dave personal preferences and project notes.",
    });
    const daveFactKey = "Person:dave:secretNote";
    await call("knowledge.fact.record", {
      factKey: daveFactKey,
      subject: { type: "Person", id: "dave", principal: "dave", name: "Dave" },
      predicate: "secretNote",
      value: "ERASE_ME_SENSITIVE_V1_TOKEN",
      source: { workspace: "default", type: "drive.file", id: daveDoc.id },
      principalId: "dave",
      validFrom: "2026-09-01",
      mode: "assert",
    });
    currentNow = Date.UTC(2026, 10, 12, 10, 0, 0);
    await call("knowledge.fact.record", {
      factKey: daveFactKey,
      subject: { type: "Person", id: "dave", principal: "dave", name: "Dave" },
      predicate: "secretNote",
      value: "ERASE_ME_SENSITIVE_V2_TOKEN",
      source: { workspace: "default", type: "drive.file", id: daveDoc.id },
      principalId: "dave",
      validFrom: "2026-10-01",
      mode: "correct",
    });
    assert.equal((await call<FactHistoryResult>("knowledge.fact.history", { factKey: daveFactKey }, ada)).versions.length, 2);

    // Trigger models.learning.erasure.request for Dave -> cascades via KNOWLEDGE_ERASURE_PORT to delete EVERY version!
    await call("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);
    await call("models.learning.erasure.request", { userId: "dave", reason: "Right to erasure (GDPR Art. 17)" }, ada);

    // EVERY bitemporal version of Dave's facts is physically gone!
    assert.deepEqual((await call<FactHistoryResult>("knowledge.fact.history", { factKey: daveFactKey }, ada)).versions, []);
    assert.deepEqual((await call<FactsListResult>("knowledge.facts.list", { factKey: daveFactKey, knownAt: "2026-10-01" }, ada)).facts, []);
    assert.deepEqual((await call<FactsListResult>("knowledge.facts.list", { factKey: daveFactKey, asOf: "2026-09-15" }, ada)).facts, []);

    // Audit log records erasure with ZERO erased content!
    const auditEntries = await database.work.audit.list({ workspace: "default", capability: "knowledge.person.erase", limit: 20 });
    assert.ok(auditEntries.length >= 1, "Expected knowledge.person.erase audit entry");
    const erasureAudit = auditEntries.find((e) => e.operation?.knowledgeErasure?.userId === "dave");
    assert.ok(erasureAudit, `Expected erasure audit for dave: ${JSON.stringify(auditEntries)}`);
    assert.ok((erasureAudit.operation?.knowledgeErasure?.factsDeleted ?? 0) >= 2);
    const serializedAudit = JSON.stringify(erasureAudit);
    assert.equal(serializedAudit.includes("ERASE_ME_SENSITIVE_V1_TOKEN"), false);
    assert.equal(serializedAudit.includes("ERASE_ME_SENSITIVE_V2_TOKEN"), false);

    // U.8 Consumer checks:
    // 1) M.9 Simulated Company carries time-varying price policy (changing 1 Oct) + Globex renewal contract conflict + caseTimestamp.
    const simEn = getSimulatedCompany("en");
    assert.ok(SIMULATED_COMPANY.bitemporalFacts.some((f) => f.factKey === "org.PricePolicy:enterprise-seat-rate:monthlyRateUsd" && f.validTo !== null));
    assert.ok(SIMULATED_COMPANY.bitemporalFacts.some((f) => f.factKey === "org.PricePolicy:enterprise-seat-rate:monthlyRateUsd" && f.validTo === null));
    assert.ok(simEn.knowledgeConflicts.length >= 1);
    assert.ok(SIMULATED_COMPANY.replayCases.some((c) => typeof c.caseTimestamp === "string" && Number.isFinite(Date.parse(c.caseTimestamp))));

    // 2) N.6 Pending changes persist knownAt on record and audit entry.
    await database.pendingChanges.savePendingChange({
      id: "pc-bp68-known-at",
      workspaceId: "default",
      ownerUserId: "ada",
      targetKind: "drive.file",
      targetId: policyQ4.id,
      targetLabel: "PricePolicy-Q4",
      summary: "Apply Q4 pricing note",
      priority: "P1",
      computedFactsJson: JSON.stringify({ kind: "document", summaryLines: ["1 paragraph"] }),
      provenanceJson: JSON.stringify({ triggerKind: "person", outsideOrg: false, suggestedByContent: false }),
      requiresDetailReview: false,
      requireDetailReasonsJson: "[]",
      canUndo: true,
      status: "pending",
      shownSnapshotJson: JSON.stringify({
        summary: "Apply Q4 pricing note",
        computedFacts: { kind: "document", summaryLines: ["1 paragraph"] },
        provenance: { triggerKind: "person", outsideOrg: false, suggestedByContent: false },
        requiresDetailReview: false,
        requireDetailReasons: [],
        canUndo: true,
        capturedAt: currentNow,
        knownAt: currentNow,
      }),
      fingerprint: "fp-bp68",
      storageBytes: 0,
      changesRequestedCount: 0,
      editedBeforeConfirm: false,
      knownAt: currentNow,
      createdAt: currentNow,
      updatedAt: currentNow,
    });
    const loadedPending = await database.pendingChanges.getPendingChange("default", "pc-bp68-known-at");
    assert.equal(loadedPending?.knownAt, currentNow);

    // 3) M.4 Sandbox replay port (BITEMPORAL_KNOWLEDGE_PORT) honors knownAt cutoff (no future fact leakage!).
    const knownBeforeCorrection = await call<FactsListResult>("knowledge.facts.list", {
      factKey: budgetFactKey,
      asOf: Date.UTC(2026, 10, 4, 12, 0, 0),
      knownAt: Date.UTC(2026, 10, 4, 12, 0, 0),
    }, ada);
    assert.equal(knownBeforeCorrection.facts[0]?.value, "$120,000");

    void server;
  });

  test(`${engine}: BP68 Round 1 security, anti-oracle, protected-file, erasure & filter regressions`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    let currentNow = Date.UTC(2026, 9, 10, 12, 0, 0);
    const dbUrl = pg ? await pg.database() : undefined;

    const { database, person, capability, app } = await accountsServer(
      t,
      {
        WORKSPACE_MODULES:
          "organization,authorization,admin,files,drive,office,exchange,models,knowledge,contacts,notifications,copilot",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
        WORKSPACE_TESTING: "1",
        ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: dbUrl! } : {}),
      },
      undefined,
      { clock: () => currentNow },
    );

    const ada = await person("ada", "owner");
    const hedy = await person("hedy", "admin"); // Org admin WITHOUT file access (KNO-003 / ADR 0081).
    const bob = await person("bob", "member");
    const guest = await person("guest1", "guest");
    const dave = await person("dave", "member");
    await database.accounts.addAdministrator("ada@example.com", currentNow);
    await database.accounts.claimAdministrator("ada@example.com", "ada");

    // Delegated app WITHOUT administer permission (Finding #2).
    const adaNonAdminApp = (await app("Ada NonAdmin App", ada, "read write")).headers;

    const call = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada): Promise<T> => {
      const res = await capability(id, input, actor);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };
    const replaceCommitted = async (
      ref: { workspace: string; type: string; id: string },
      payload: Parameters<typeof database.knowledge.replace>[2],
    ) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (await database.knowledge.replace(ref, await database.knowledge.begin(ref), payload)) return;
        await wait(50);
      }
      assert.fail(`replaceCommitted failed after retries for ${ref.id}`);
    };

    // --- Finding #1: Guest blocked, read-only viewer blocked, cross-principal tagging blocked, unreadable fact sabotage/exfil blocked ---
    const adaSecret = await call<{ id: string }>("office.document.create", { kind: "doc", name: "AdaConfidential", text: "Ada secret valuation $999M" });
    const sharedViewOnly = await call<{ id: string }>("office.document.create", { kind: "doc", name: "ViewOnlyDoc", text: "Public note" });
    await call("drive.access.grant", { id: sharedViewOnly.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    await call("drive.access.grant", { id: sharedViewOnly.id, subject: { kind: "user", id: "guest1" }, role: "viewer" });
    const bobOwned = await call<{ id: string }>("office.document.create", { kind: "doc", name: "BobOwned", text: "Bob own file" }, bob);

    // Guest cannot record facts even on a readable doc.
    const guestRecord = await capability("knowledge.fact.record", {
      subject: { type: "Topic", id: "t-guest" },
      predicate: "note",
      value: "guest value",
      source: { workspace: "default", type: "drive.file", id: sharedViewOnly.id },
    }, guest);
    assert.equal(guestRecord.status, 403);

    // Read-only viewer Bob cannot record facts backed by a doc he cannot edit.
    const viewerRecord = await capability("knowledge.fact.record", {
      subject: { type: "Topic", id: "t-viewer" },
      predicate: "note",
      value: "viewer value",
      source: { workspace: "default", type: "drive.file", id: sharedViewOnly.id },
    }, bob);
    assert.equal(viewerRecord.status, 403);

    // Editor Bob cannot tag another user via principalId, subject.principal, or object.principal.
    const spoofPrincipal = await capability("knowledge.fact.record", {
      subject: { type: "Topic", id: "t-bob" },
      predicate: "note",
      value: "spoofed",
      principalId: "ada",
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
    }, bob);
    assert.equal(spoofPrincipal.status, 403);
    const spoofSubjectPrincipal = await capability("knowledge.fact.record", {
      subject: { type: "Person", principal: "ada" },
      predicate: "note",
      value: "spoofed-subject",
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
    }, bob);
    assert.equal(spoofSubjectPrincipal.status, 403);
    const spoofObjectPrincipal = await capability("knowledge.fact.record", {
      subject: { type: "Topic", id: "t-bob-obj" },
      predicate: "assignedTo",
      object: { type: "Person", principal: "ada" },
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
    }, bob);
    assert.equal(spoofObjectPrincipal.status, 403);

    // Ada records a confidential fact backed by adaSecret.
    const secretKey = "Project:topsecret:dealPrice";
    const adaSecretFact = await call<{ fact: BitemporalFact }>("knowledge.fact.record", {
      factKey: secretKey,
      subject: { type: "Project", id: "proj-topsecret", name: "TopSecret" },
      predicate: "dealPrice",
      value: "$999M_CONFIDENTIAL",
      source: { workspace: "default", type: "drive.file", id: adaSecret.id },
      validFrom: "2026-09-01",
      mode: "assert",
    }, ada);

    // Bob CANNOT retract Ada's unreadable confidential fact using Bob's own doc!
    const bobRetract = await capability("knowledge.fact.record", {
      factKey: secretKey,
      subject: { type: "Project", id: "proj-topsecret" },
      predicate: "dealPrice",
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
      mode: "retract",
    }, bob);
    assert.equal(bobRetract.status, 404);

    // Bob CANNOT correct Ada's unreadable confidential fact by factId or factKey!
    const bobCorrectById = await capability("knowledge.fact.record", {
      factKey: secretKey,
      subject: { type: "Project", id: "proj-topsecret" },
      predicate: "dealPrice",
      value: "sabotaged",
      supersedesFactId: adaSecretFact.fact.id,
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
      mode: "correct",
    }, bob);
    assert.equal(bobCorrectById.status, 404);

    // Bob asserting a conflicting value on secretKey must NOT receive `conflict` or `inConflict: true` (anti-oracle)!
    const bobAssert = await call<{ fact: BitemporalFact; conflict?: KnowledgeConflict }>("knowledge.fact.record", {
      factKey: secretKey,
      subject: { type: "Project", id: "proj-topsecret" },
      predicate: "dealPrice",
      value: "$10M_GUESS",
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
      validFrom: "2026-09-15",
      mode: "assert",
    }, bob);
    assert.equal(bobAssert.conflict, undefined, "Caller who cannot read competing confidential source must NOT see conflict");
    assert.equal(bobAssert.fact.inConflict, false, "Single-fact conflict oracle must be masked");
    assert.equal(bobAssert.fact.conflictGroupId, undefined);

    // Bob listing facts on secretKey also sees inConflict === false and conflicts: []!
    const bobList = await call<FactsListResult>("knowledge.facts.list", { factKey: secretKey }, bob);
    assert.equal(bobList.facts.length, 1);
    assert.equal(bobList.facts[0].inConflict, false);
    assert.equal(bobList.facts[0].conflictGroupId, undefined);
    assert.equal(bobList.conflicts.length, 0);

    // --- Finding #2 + Round 2: Admin without source access sees ZERO hidden conflicts & ZERO leaked attention notifications ---
    // Hedy (admin) has NO read access to adaSecret or bobOwned -> sees ZERO conflicts in queue AND ZERO notifications/values!
    const hedyConflicts = await call<ConflictListResult>("knowledge.conflict.list", { status: "open" }, hedy);
    assert.equal(hedyConflicts.conflicts.some((c) => c.factKey === secretKey), false);
    const hedyAttention = await call<{ items: Record<string, unknown>[] }>("notifications.attention.list", { status: "all" }, hedy);
    assert.equal(hedyAttention.items.some((item) => item.kind === "knowledge.conflict"), false, "Admin without source access must not receive conflict attention notifications");
    assert.equal(JSON.stringify(hedyAttention).includes("$999M_CONFIDENTIAL"), false, "Confidential fact value must NEVER leak into attention notifications");
    assert.equal(JSON.stringify(hedyAttention).includes("$10M_GUESS"), false, "Confidential fact value must NEVER leak into attention notifications");

    // Ada (who has NO read access to bobOwned yet) and Bob (who has NO read access to adaSecret) also receive ZERO leaked conflict notifications!
    const adaAttentionBeforeShare = await call<{ items: Record<string, unknown>[] }>("notifications.attention.list", { status: "all" }, ada);
    assert.equal(JSON.stringify(adaAttentionBeforeShare).includes("$10M_GUESS"), false);
    assert.equal(JSON.stringify(adaAttentionBeforeShare).includes(secretKey), false);
    const bobAttention = await call<{ items: Record<string, unknown>[] }>("notifications.attention.list", { status: "all" }, bob);
    assert.equal(JSON.stringify(bobAttention).includes("$999M_CONFIDENTIAL"), false);
    assert.equal(JSON.stringify(bobAttention).includes(secretKey), false);

    // Grant Ada read access to bobOwned so Ada sees the open conflict, then verify delegated non-admin app cannot resolve it!
    await call("drive.access.grant", { id: bobOwned.id, subject: { kind: "user", id: "ada" }, role: "viewer" }, bob);
    const adaConflicts = await call<ConflictListResult>("knowledge.conflict.list", { status: "open" }, ada);
    const secretConflict = adaConflicts.conflicts.find((c) => c.factKey === secretKey);
    assert.ok(secretConflict, "Ada who can read both sources sees the open conflict");

    // Hedy (admin without read access to sources) is forbidden from resolving — even with a bogus winningFactId (no 400 oracle)!
    const hedyResolve = await capability("knowledge.conflict.resolve", { id: secretConflict.id, winningFactId: adaSecretFact.fact.id }, hedy);
    assert.equal(hedyResolve.status, 403);
    const hedyResolveBogus = await capability("knowledge.conflict.resolve", { id: secretConflict.id, winningFactId: "not-a-member-fact-id" }, hedy);
    assert.equal(hedyResolveBogus.status, 403);

    // Delegated app WITHOUT administer permission cannot resolve!
    const delegatedResolve = await capability("knowledge.conflict.resolve", { id: secretConflict.id, winningFactId: adaSecretFact.fact.id }, adaNonAdminApp);
    assert.equal(delegatedResolve.status, 403);

    // Same-source update eliminating disagreement auto-resolves open conflict (Finding #11)!
    await call("knowledge.fact.record", {
      factKey: secretKey,
      subject: { type: "Project", id: "proj-topsecret" },
      predicate: "dealPrice",
      value: "$999M_CONFIDENTIAL",
      source: { workspace: "default", type: "drive.file", id: bobOwned.id },
      validFrom: "2026-09-15",
      mode: "assert",
    }, bob);
    const afterAgree = await call<ConflictListResult>("knowledge.conflict.list", { status: "open" }, ada);
    assert.equal(afterAgree.conflicts.some((c) => c.id === secretConflict.id), false);

    // Even after the conflict is resolved, Hedy (without source read access) still receives 403 (no 409 state oracle)!
    const hedyResolveAfterClosed = await capability("knowledge.conflict.resolve", { id: secretConflict.id, winningFactId: adaSecretFact.fact.id }, hedy);
    assert.equal(hedyResolveAfterClosed.status, 403);

    // --- Finding #3: Uniform hiding on knowledge.fact.history({ factId }) for unreadable fact ---
    const bobProbe = await call<FactHistoryResult>("knowledge.fact.history", { factId: adaSecretFact.fact.id }, bob);
    assert.deepEqual(bobProbe, { factKey: "", versions: [] });

    // --- Finding #5: Protected (shielded) file purges historical body passages & blocks facts ---
    const vaultFolder = await call<{ id: string }>("drive.folder.create", { name: "ShieldedVault" }, ada);
    const vaultDoc = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "VaultDoc",
      folder: vaultFolder.id,
      text: "ShieldedSecretBodyToken42 is inside vault.",
    }, ada);
    const vaultRef = { workspace: "default", type: "drive.file", id: vaultDoc.id };
    await database.files.putFileVersion("default", {
      id: `vault-v1-${vaultDoc.id}`,
      fileId: vaultDoc.id,
      versionNumber: 1,
      contentRevision: 1,
      createdBy: "ada",
      createdAt: Date.UTC(2026, 8, 1),
    });
    await replaceCommitted(vaultRef, {
      resource: vaultRef,
      module: "drive",
      places: [{ workspace: "default", type: "drive.file", id: vaultFolder.id }],
      passages: [{
        passage: {
          id: `vault-p1-${vaultDoc.id}`,
          resource: vaultRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: `vault-v1-${vaultDoc.id}`,
          language: "en",
          updatedAt: Date.UTC(2026, 8, 1),
          text: "ShieldedSecretBodyToken42 v1 body.",
        },
        words: ["shieldedsecretbodytoken42", "v1", "body"],
      }],
      documentVersion: `vault-v1-${vaultDoc.id}`,
      recordedAt: Date.UTC(2026, 8, 1),
    });
    await replaceCommitted(vaultRef, {
      resource: vaultRef,
      module: "drive",
      places: [{ workspace: "default", type: "drive.file", id: vaultFolder.id }],
      passages: [{
        passage: {
          id: `vault-p2-${vaultDoc.id}`,
          resource: vaultRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: `vault-v2-${vaultDoc.id}`,
          language: "en",
          updatedAt: Date.UTC(2026, 9, 1),
          text: "ShieldedSecretBodyToken42 v2 body.",
        },
        words: ["shieldedsecretbodytoken42", "v2", "body"],
      }],
      documentVersion: `vault-v2-${vaultDoc.id}`,
      recordedAt: Date.UTC(2026, 9, 1),
    });
    const vaultFactKey = "Document:vault:secret";
    await call("knowledge.fact.record", {
      factKey: vaultFactKey,
      subject: { type: "Document", id: vaultDoc.id },
      predicate: "secret",
      value: "VAULT_BODY_FACT",
      source: vaultRef,
      validFrom: "2026-09-01",
    }, ada);
    assert.equal((await call<FactsListResult>("knowledge.facts.list", { factKey: vaultFactKey }, ada)).facts.length, 1);

    // Protect the folder -> worker re-indexes vaultDoc as `:protected`, purging historical body versions & blocking body facts!
    await call("authorization.protection.set", {
      resource: { type: "drive.file", id: vaultFolder.id },
      reverifyHours: 1,
      approvers: "administrators",
    }, ada);
    const waitShielded = Date.now() + 20_000;
    while ((await database.knowledge.listPassageVersions?.("default", vaultRef) ?? []).length > 0) {
      assert.ok(Date.now() < waitShielded, "Timed out waiting for protected file historical versions to purge");
      await wait(75);
    }
    const histAfterProtect = await call<KnowledgeSearchPage>("knowledge.search", { query: "ShieldedSecretBodyToken42", asOf: "2026-09-15" }, ada);
    assert.equal(histAfterProtect.passages.length, 0);
    const factsAfterProtect = await call<FactsListResult>("knowledge.facts.list", { factKey: vaultFactKey }, ada);
    assert.equal(factsAfterProtect.facts.length, 0);
    const recordOnProtected = await capability("knowledge.fact.record", {
      factKey: vaultFactKey,
      subject: { type: "Document", id: vaultDoc.id },
      predicate: "secret",
      value: "blocked",
      source: vaultRef,
    }, ada);
    assert.equal(recordOnProtected.status, 403);

    // --- Finding #6: Member self-erasure via HTTP + complete erasure (raw subject_id, passage_versions.people, resolved_by) ---
    const daveDoc = await call<{ id: string }>("office.document.create", { kind: "doc", name: "DaveSelfDoc", text: "Dave notes" }, dave);
    const daveRef = { workspace: "default", type: "drive.file", id: daveDoc.id };
    const daveSelfKey = "Person:dave:selfFact";
    await call("knowledge.fact.record", {
      factKey: daveSelfKey,
      subject: { type: "Person", id: "dave", name: "Dave" }, // raw userId as subject_id!
      predicate: "selfFact",
      value: "DAVE_PRIVATE_INFO",
      source: daveRef,
      validFrom: "2026-09-01",
    }, dave);
    // Archive a historical passage attributing `people: ["dave"]`.
    await replaceCommitted(daveRef, {
      resource: daveRef,
      module: "drive",
      places: [],
      passages: [{
        passage: {
          id: `dave-v1-${daveDoc.id}`,
          resource: daveRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: "dv1",
          language: "en",
          updatedAt: Date.UTC(2026, 8, 1),
          text: "DaveAttributedPassageV1",
          people: ["dave"],
        },
        words: ["daveattributedpassagev1"],
      }],
      documentVersion: "dv1",
      recordedAt: Date.UTC(2026, 8, 1),
    });
    await replaceCommitted(daveRef, {
      resource: daveRef,
      module: "drive",
      places: [],
      passages: [{
        passage: {
          id: `dave-v2-${daveDoc.id}`,
          resource: daveRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: "dv2",
          language: "en",
          updatedAt: Date.UTC(2026, 9, 1),
          text: "NeutralPassageV2",
        },
        words: ["neutralpassagev2"],
      }],
      documentVersion: "dv2",
      recordedAt: Date.UTC(2026, 9, 1),
    });
    const daveVersionsBefore = await database.knowledge.listPassageVersions?.("default", daveRef) ?? [];
    assert.equal(daveVersionsBefore.some((v) => v.passage.people?.includes("dave")), true);

    // Dave CANNOT erase Ada, and Guest/NonAdmin delegated app CANNOT erase!
    assert.equal((await capability("knowledge.person.erase", { userId: "ada" }, dave)).status, 403);
    assert.equal((await capability("knowledge.person.erase", { userId: "guest1" }, guest)).status, 403);
    assert.equal((await capability("knowledge.person.erase", { userId: "ada" }, adaNonAdminApp)).status, 403);

    // Regular member Dave CAN directly erase his OWN knowledge history via HTTP!
    const selfErased = await call<{ factsDeleted: number }>("knowledge.person.erase", { reason: "Self erasure" }, dave);
    assert.ok(selfErased.factsDeleted >= 1);
    assert.deepEqual((await call<FactHistoryResult>("knowledge.fact.history", { factKey: daveSelfKey }, dave)).versions, []);
    const daveVersionsAfter = await database.knowledge.listPassageVersions?.("default", daveRef) ?? [];
    assert.equal(daveVersionsAfter.some((v) => v.passage.people?.includes("dave")), false, "Historical passage versions attributing dave must be erased");

    // --- Finding #7: Backdated live passage (validFrom < knownAt < recordedAt) does NOT leak into earlier knownAt ---
    const backdatedDoc = await call<{ id: string }>("office.document.create", { kind: "doc", name: "BackdatedReport", text: "BackdatedReportText" }, ada);
    const backdatedRef = { workspace: "default", type: "drive.file", id: backdatedDoc.id };
    await replaceCommitted(backdatedRef, {
      resource: backdatedRef,
      module: "drive",
      places: [],
      passages: [{
        passage: {
          id: `bd-p1-${backdatedDoc.id}`,
          resource: backdatedRef,
          anchor: { kind: "paragraph", start: 0 },
          revision: "bd-v1",
          language: "en",
          updatedAt: Date.UTC(2026, 8, 1), // validFrom = Sep 1
          text: "BackdatedUniqueToken777",
        },
        words: ["backdateduniquetoken777"],
      }],
      documentVersion: "bd-v1",
      updatedAt: Date.UTC(2026, 8, 1),
      recordedAt: Date.UTC(2026, 9, 20), // indexed/recorded Oct 20!
    });
    const replayBeforeRecorded = await call<KnowledgeSearchPage>("knowledge.search", {
      query: "BackdatedUniqueToken777",
      asOf: "2026-09-15",
      knownAt: "2026-10-01",
    }, ada);
    assert.equal(replayBeforeRecorded.passages.length, 0, "Backdated document recorded Oct 20 must not appear in Oct 1 knownAt query");

    // --- Finding #12: Ontology ownerId validation rejects relation ownerId and guest/non-existent ownerId ---
    const badRelationOwner = await capability("knowledge.ontology.change", {
      action: "draft",
      expectedWorkspace: "default",
      expectedRevision: 0,
      mappings: [{ id: "org.relOwned", kind: "relation", source: "authorOf", description: "Bad owner on relation", ownerId: "bob" }],
    }, ada);
    assert.equal(badRelationOwner.status, 400);

    const badGuestOwner = await capability("knowledge.ontology.change", {
      action: "draft",
      expectedWorkspace: "default",
      expectedRevision: 0,
      mappings: [{ id: "org.GuestOwned", kind: "type", source: "Document", description: "Bad guest owner", ownerId: "guest1" }],
    }, ada);
    assert.equal(badGuestOwner.status, 400);
  });
}

// =============================================================================
// U.7 Lossless Migration Upgrade Drill: pre-685 facts & passages -> 685..687
// on BOTH SQLite and PostgreSQL
// =============================================================================
for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: U.7 lossless upgrade migration (<= 674 -> 685..687) preserves every existing fact, passage, and pending change`, async (t) => {
    const preMigrations = workspaceMigrations.filter((m) => m.id <= 674);
    const allMigrations = workspaceMigrations;
    const seededAt = Date.UTC(2026, 7, 1, 12, 0, 0);
    const legacyResKey = JSON.stringify(["drive.file", "legacy-doc", null, null]);
    const legacyPersonEntity = JSON.stringify({ id: "ent-p1", type: "Person", principal: "u-ada" });
    const legacyDocEntity = JSON.stringify({ id: "ent-d1", type: "Document", resource: { workspace: "default", type: "drive.file", id: "legacy-doc" } });
    const legacyPassageJson = JSON.stringify({
      id: "pass-legacy-1",
      resource: { workspace: "default", type: "drive.file", id: "legacy-doc" },
      anchor: { kind: "paragraph", index: 0 },
      revision: "rev-1",
      language: "en",
      updatedAt: seededAt,
      text: "Legacy policy text",
    });

    if (engine === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "ow-bp68-upgrade-sqlite-"));
      t.after(() => removeTestDirectory(dir));
      const path = join(dir, "workspace.sqlite");

      const before = openDatabase(path, preMigrations);
      before.prepare("INSERT OR IGNORE INTO workspaces(id, name, join_policy, created_at, created_by) VALUES(?,?,?,?,?)")
        .run("default", "My organization", "anyone", seededAt, "system");
      before.prepare("INSERT INTO knowledge_resources(workspace_id, resource_key, generation, module, passage_revision, passage_updated_at, search_version) VALUES(?,?,?,?,?,?,?)")
        .run("default", legacyResKey, 1, "drive", "rev-1", seededAt, 1);
      before.prepare("INSERT INTO knowledge_entities(workspace_id, id, type, resource_key, entity) VALUES(?,?,?,?,?)")
        .run("default", "ent-p1", "Person", null, legacyPersonEntity);
      before.prepare("INSERT INTO knowledge_entities(workspace_id, id, type, resource_key, entity) VALUES(?,?,?,?,?)")
        .run("default", "ent-d1", "Document", legacyResKey, legacyDocEntity);
      before.prepare("INSERT INTO knowledge_relations(workspace_id, id, type, from_id, to_id) VALUES(?,?,?,?,?)")
        .run("default", "rel-legacy-1", "authorOf", "ent-p1", "ent-d1");
      before.prepare("INSERT INTO knowledge_provenance(workspace_id, relation_id, resource_key, module, origin) VALUES(?,?,?,?,?)")
        .run("default", "rel-legacy-1", legacyResKey, "drive", "module");
      before.prepare("INSERT INTO knowledge_passages(workspace_id, id, resource_key, module, resource_type, passage, words, field) VALUES(?,?,?,?,?,?,?,?)")
        .run("default", "pass-legacy-1", legacyResKey, "drive", "drive.file", legacyPassageJson, "legacy policy text", "body");
      before.prepare("INSERT INTO pending_changes(workspace_id, id, owner_user_id, target_kind, target_id, target_label, summary, priority, computed_facts_json, provenance_json, requires_detail_review, require_detail_reasons_json, can_undo, status, shown_snapshot_json, fingerprint, storage_bytes, changes_requested_count, edited_before_confirm, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run("default", "pc-legacy-1", "u-ada", "drive.file", "legacy-doc", "Legacy Policy", "Summary", "P1", "{}", "{}", 0, "[]", 1, "pending", "{}", "fp-legacy", 0, 0, 0, seededAt, seededAt);
      before.close();

      // Upgrade through 685, 686, 687!
      const after = openDatabase(path, allMigrations);
      t.after(() => after.close());

      const prov = after.prepare("SELECT valid_from, valid_to, recorded_at, superseded_at, fact_key, in_conflict FROM knowledge_provenance WHERE workspace_id='default' AND relation_id='rel-legacy-1'").get() as Record<string, unknown>;
      assert.ok(prov, "Pre-existing provenance row must survive upgrade");
      assert.equal(Number(prov.valid_from), seededAt);
      assert.equal(prov.valid_to, null);
      assert.equal(Number(prov.recorded_at), seededAt);
      assert.equal(prov.superseded_at, null);
      assert.equal(Number(prov.in_conflict), 0);

      const fact = after.prepare("SELECT id, valid_from, valid_to, recorded_at, superseded_at FROM knowledge_facts WHERE workspace_id='default' AND relation_id='rel-legacy-1'").get() as Record<string, unknown>;
      assert.ok(fact, "Pre-existing provenance must be losslessly backfilled into knowledge_facts");
      assert.equal(Number(fact.valid_from), seededAt);
      assert.equal(fact.valid_to, null);
      assert.equal(Number(fact.recorded_at), seededAt);
      assert.equal(fact.superseded_at, null);

      const passage = after.prepare("SELECT document_version, version_valid_from, version_valid_to FROM knowledge_passages WHERE workspace_id='default' AND id='pass-legacy-1'").get() as Record<string, unknown>;
      assert.ok(passage, "Pre-existing passage must survive upgrade");
      assert.equal(Number(passage.version_valid_from), seededAt);
      assert.equal(passage.version_valid_to, null);

      const pending = after.prepare("SELECT known_at FROM pending_changes WHERE workspace_id='default' AND id='pc-legacy-1'").get() as Record<string, unknown>;
      assert.equal(Number(pending.known_at), seededAt);
    } else {
      const pg = await startTestPostgres();
      t.after(() => pg.stop());
      const url = await pg.database();

      const before = await openPostgres(url, preMigrations);
      await before.pool.query("INSERT INTO workspaces(id, name, join_policy, created_at, created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", ["default", "My organization", "anyone", seededAt, "system"]);
      await before.pool.query("INSERT INTO knowledge_resources(workspace_id, resource_key, generation, module, passage_revision, passage_updated_at, search_version) VALUES($1,$2,$3,$4,$5,$6,$7)", ["default", legacyResKey, 1, "drive", "rev-1", seededAt, 1]);
      await before.pool.query("INSERT INTO knowledge_entities(workspace_id, id, type, resource_key, entity) VALUES($1,$2,$3,$4,$5)", ["default", "ent-p1", "Person", null, legacyPersonEntity]);
      await before.pool.query("INSERT INTO knowledge_entities(workspace_id, id, type, resource_key, entity) VALUES($1,$2,$3,$4,$5)", ["default", "ent-d1", "Document", legacyResKey, legacyDocEntity]);
      await before.pool.query("INSERT INTO knowledge_relations(workspace_id, id, type, from_id, to_id) VALUES($1,$2,$3,$4,$5)", ["default", "rel-legacy-1", "authorOf", "ent-p1", "ent-d1"]);
      await before.pool.query("INSERT INTO knowledge_provenance(workspace_id, relation_id, resource_key, module, origin) VALUES($1,$2,$3,$4,$5)", ["default", "rel-legacy-1", legacyResKey, "drive", "module"]);
      await before.pool.query("INSERT INTO knowledge_passages(workspace_id, id, resource_key, module, resource_type, passage, words, field) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", ["default", "pass-legacy-1", legacyResKey, "drive", "drive.file", legacyPassageJson, "legacy policy text", "body"]);
      await before.pool.query("INSERT INTO pending_changes(workspace_id, id, owner_user_id, target_kind, target_id, target_label, summary, priority, computed_facts_json, provenance_json, requires_detail_review, require_detail_reasons_json, can_undo, status, shown_snapshot_json, fingerprint, storage_bytes, changes_requested_count, edited_before_confirm, created_at, updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)", ["default", "pc-legacy-1", "u-ada", "drive.file", "legacy-doc", "Legacy Policy", "Summary", "P1", "{}", "{}", 0, "[]", 1, "pending", "{}", "fp-legacy", 0, 0, 0, seededAt, seededAt]);
      await before.close();

      // Upgrade through 685, 686, 687!
      const after = await openPostgres(url, allMigrations);
      t.after(() => after.close());

      const prov = (await after.pool.query("SELECT valid_from, valid_to, recorded_at, superseded_at, fact_key, in_conflict FROM knowledge_provenance WHERE workspace_id='default' AND relation_id='rel-legacy-1'")).rows[0];
      assert.ok(prov, "Pre-existing provenance row must survive upgrade on PostgreSQL");
      assert.equal(Number(prov.valid_from), seededAt);
      assert.equal(prov.valid_to, null);
      assert.equal(Number(prov.recorded_at), seededAt);
      assert.equal(prov.superseded_at, null);
      assert.equal(Number(prov.in_conflict), 0);

      const fact = (await after.pool.query("SELECT id, valid_from, valid_to, recorded_at, superseded_at FROM knowledge_facts WHERE workspace_id='default' AND relation_id='rel-legacy-1'")).rows[0];
      assert.ok(fact, "Pre-existing provenance must be losslessly backfilled into knowledge_facts on PostgreSQL");
      assert.equal(Number(fact.valid_from), seededAt);
      assert.equal(fact.valid_to, null);
      assert.equal(Number(fact.recorded_at), seededAt);
      assert.equal(fact.superseded_at, null);

      const passage = (await after.pool.query("SELECT document_version, version_valid_from, version_valid_to FROM knowledge_passages WHERE workspace_id='default' AND id='pass-legacy-1'")).rows[0];
      assert.ok(passage, "Pre-existing passage must survive upgrade on PostgreSQL");
      assert.equal(Number(passage.version_valid_from), seededAt);
      assert.equal(passage.version_valid_to, null);

      const pending = (await after.pool.query("SELECT known_at FROM pending_changes WHERE workspace_id='default' AND id='pc-legacy-1'")).rows[0];
      assert.equal(Number(pending.known_at), seededAt);
    }
  });
}
