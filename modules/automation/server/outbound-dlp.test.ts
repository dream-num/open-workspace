import assert from "node:assert/strict";
import test from "node:test";
import { enforceOutboundDlp, partitionLabeledFiles, sanitizeSentArguments } from "./outbound-dlp.ts";

test("sanitizeSentArguments recursively caps nested arrays, objects, and long strings", () => {
  const huge = "x".repeat(1500);
  const sanitized = sanitizeSentArguments({
    matrix: [[huge, { inner: huge }]],
    deep: { a: { b: { c: { d: { e: { f: { g: "too-deep" } } } } } } },
  });
  const matrix = sanitized.matrix as unknown[][];
  assert.equal((matrix[0][0] as string).length, 1003);
  assert.equal(((matrix[0][1] as { inner: string }).inner).length, 1003);
  assert.deepEqual(
    ((((((sanitized.deep as Record<string, unknown>).a as Record<string, unknown>).b as Record<string, unknown>).c as Record<string, unknown>).d as Record<string, unknown>).e),
    {},
  );
});

test("enforceOutboundDlp inspects Object.keys and fails closed when depth or field budgets are exceeded", async () => {
  // Typed email hidden in an object key is caught even when value is numeric.
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: { "alice.secret@corp.example": 1 },
      policyMode: "none",
      dlp: { userPrompt: "market trends" },
    }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );

  // Exceeding MAX_SCAN_DEPTH (8) fails closed with invalid_input instead of silently truncating.
  let deep: Record<string, unknown> = { leaf: "bob@secret.example" };
  for (let i = 0; i < 12; i += 1) deep = { nest: deep };
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: deep,
      policyMode: "none",
      dlp: { userPrompt: "safe" },
    }),
    (err: unknown) => (err as { code?: string })?.code === "invalid_input",
  );

  // Exceeding MAX_SCAN_STRINGS (256) fails closed with invalid_input.
  const many: Record<string, string> = {};
  for (let i = 0; i < 200; i += 1) many[`k_${i}`] = `v_${i}`;
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: many,
      policyMode: "none",
      dlp: { userPrompt: "safe" },
    }),
    (err: unknown) => (err as { code?: string })?.code === "invalid_input",
  );
});

test("partitionLabeledFiles fails closed when fileLabels throws", async () => {
  await assert.rejects(
    () => partitionLabeledFiles("default", ["f-1"], {
      fileLabels: async () => { throw new Error("label store unreachable"); },
    }),
    (err: unknown) => (err as { code?: string })?.code === "unavailable",
  );
});

test("enforceOutboundDlp blocks typed sensitive values even when userPrompt is undefined, blocks BP30 sourceFileIds regardless of unrelated snippets, and catches partial labeled phrases", async () => {
  // Missing userPrompt fails closed (treated as "").
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: { query: "Wire $50,000 to ceo@acme.example" },
      policyMode: "none",
    }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );

  // BP30-labeled sourceFileIds MUST NOT be bypassed by passing unrelated labeledContentSnippets.
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: { query: "harmless search" },
      policyMode: "excerpts",
      dlp: {
        userPrompt: "harmless search",
        sourceFileIds: ["file-conf"],
        labeledContentSnippets: ["totally unrelated snippet text"],
      },
      fileLabels: {
        fileLabels: async () => [{ labelId: "lbl-conf", labelName: "Confidential", values: {} }],
      },
    }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );

  // Partial 3-word phrase & distinctive codename extracted from a longer labeled snippet are caught.
  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: { query: "project obsidian acquisition valuation" },
      policyMode: "excerpts",
      dlp: {
        userPrompt: "compare industry multiples",
        labeledContentSnippets: ["Top secret board memo: Project Obsidian acquisition valuation is confidential under codename OBSIDIAN-9912-SECRET."],
      },
    }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );

  await assert.rejects(
    () => enforceOutboundDlp({
      workspace: "default",
      connectionName: "Tavily",
      args: { query: "lookup OBSIDIAN-9912-SECRET" },
      policyMode: "excerpts",
      dlp: {
        userPrompt: "lookup status",
        labeledContentSnippets: ["Top secret board memo: codename OBSIDIAN-9912-SECRET."],
      },
    }),
    (err: unknown) => (err as { code?: string })?.code === "forbidden",
  );
});
