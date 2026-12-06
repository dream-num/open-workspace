import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_DEIDENTIFICATION_RULES, openAiDpoToTrlPreference, trlPreferenceToOpenAiDpo,
  type LearningRelease, type LearningReleaseSample, type TrlPreferenceSample,
} from "@open-workspace/core/learning";
import { deidentifySamplePayload, deidentifyText } from "./learning-deidentify.ts";
import { buildLearningExportPackage, validateLearningExportPackage } from "./learning-export-format.ts";

test("ontology-type de-identification masks Person, Money, Identifier, CJK/Unicode names, and custom org types deterministically", () => {
  const input = [
    "Dear Alice Johnson, please approve invoice INV-2026-0091 for $12,500.00.",
    "Contact alice.johnson@acme.test or 415-555-0192. Alice Johnson also confirmed 450 EUR with Dr. Bob Smith (SSN 123-45-6789).",
    "org.Customer: Acme Global Ltd.",
    "请\u8054\u7cfb\u5f20\u4e09\u5ba1\u6279\uFFE512,500\u62168800\u5143\uff0c\u5e76\u6284\u9001 Jos\u00e9 Garc\u00eda\u3002",
  ].join(" ");

  const result = deidentifyText(input, {
    rules: { ...DEFAULT_DEIDENTIFICATION_RULES, customTypes: ["org.Customer"] },
    knownPeople: [
      { name: "Alice Johnson", email: "alice.johnson@acme.test" },
      { name: "\u5f20\u4e09" },
      { name: "Jos\u00e9 Garc\u00eda" },
    ],
    ontologyTypes: ["Person", "Document", "Money", "org.Customer"],
  });

  // Raw PII never survives (ASCII, accented Latin, CJK names, fullwidth yen, yuan, emails, IDs)
  for (const forbidden of [
    "Alice Johnson", "Bob Smith", "alice.johnson@acme.test", "$12,500.00", "450 EUR",
    "INV-2026-0091", "415-555-0192", "123-45-6789", "Acme Global Ltd",
    "\u5f20\u4e09", "Jos\u00e9 Garc\u00eda", "\uFFE512,500", "8800\u5143",
  ]) {
    assert.ok(!result.value.includes(forbidden), `Expected "${forbidden}" to be masked in: ${result.value}`);
  }
  const person1Matches = result.value.match(/\[PERSON_1\]/g) ?? [];
  assert.equal(person1Matches.length, 2, `Alice Johnson should consistently map to [PERSON_1]: ${result.value}`);
  assert.ok(result.value.includes("[PERSON_2]"));
  assert.ok(result.value.includes("[MONEY_1]"));
  assert.ok(result.value.includes("[MONEY_2]"));
  assert.ok(result.value.includes("[MONEY_3]"));
  assert.ok(result.value.includes("[MONEY_4]"));
  assert.ok(result.value.includes("[ID_1]"));
  assert.ok(result.value.includes("[CUSTOMER_1]"));
  assert.equal(result.placeholders.Person, 4);
  assert.equal(result.placeholders.Money, 4);
  assert.ok(result.placeholders.Identifier >= 4);
});

test("de-identification scrubs payload.metadata PII while keeping opaque IDs and preserves valid JSON in tool_calls.arguments (Finding #7)", () => {
  const payload = deidentifySamplePayload({
    format: "trl_sft",
    messages: [
      { role: "user", content: "Look up org.Customer: Northwind Traders, requested by Alice Johnson." },
      {
        role: "assistant",
        content: "Looking up customer record.",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: {
            name: "crm.customer.get",
            arguments: JSON.stringify({
              customer: "Northwind Traders",
              contact: "Alice Johnson <alice.johnson@acme.test>",
              budget: "$95,000",
              note: "org.Customer: Northwind Traders",
            }),
          },
        }],
      },
    ],
    metadata: {
      captureId: "cap-opaque-123",
      sourceResourceId: "file-opaque-456",
      templateTitle: "Renewal Memo for Alice Johnson ($95,000)",
      citations: [{ resourceType: "drive.file", resourceId: "file-opaque-456", quote: "Signed by Alice Johnson at alice.johnson@acme.test for $95,000." }],
    },
  }, {
    rules: { ...DEFAULT_DEIDENTIFICATION_RULES, customTypes: ["org.Customer"] },
    knownPeople: [{ name: "Alice Johnson", email: "alice.johnson@acme.test" }],
  });

  assert.equal(payload.value.format, "trl_sft");
  const argsRaw = payload.value.messages[1].tool_calls![0].function.arguments;
  const parsedArgs = JSON.parse(argsRaw) as Record<string, string>;
  assert.equal(parsedArgs.customer, "[CUSTOMER_1]", "JSON key matching customTypes must be masked without corrupting JSON");
  assert.ok(!parsedArgs.contact.includes("Alice Johnson") && !parsedArgs.contact.includes("alice.johnson@acme.test"));
  assert.equal(parsedArgs.budget, "[MONEY_1]");
  assert.ok(!parsedArgs.note.includes("Northwind Traders"));

  const meta = payload.value.metadata as Record<string, unknown>;
  assert.equal(meta.captureId, "cap-opaque-123", "Opaque captureId must stay intact");
  assert.equal(meta.sourceResourceId, "file-opaque-456", "Opaque sourceResourceId must stay intact");
  assert.ok(!JSON.stringify(meta).includes("Alice Johnson"), "PII inside payload.metadata must be de-identified");
  assert.ok(!JSON.stringify(meta).includes("$95,000"), "Money inside payload.metadata must be de-identified");
  assert.ok(!JSON.stringify(meta).includes("alice.johnson@acme.test"), "Email inside payload.metadata must be de-identified");
});

test("TRL DPO preference samples convert losslessly to OpenAI DPO and back", () => {
  const sample: TrlPreferenceSample = {
    prompt: [
      { role: "system", content: "You write concise executive summaries." },
      { role: "user", content: "Summarize renewal for [PERSON_1] at [MONEY_1]." },
    ],
    chosen: [
      {
        role: "assistant",
        content: "Approved renewal at [MONEY_1] for [PERSON_1].",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "drive.file.get", arguments: "{\"id\":\"f1\"}" } }],
      },
    ],
    rejected: [
      { role: "assistant", content: "Here is a verbose unedited draft for [PERSON_1]." },
    ],
  };

  const openAi = trlPreferenceToOpenAiDpo(sample);
  assert.equal(openAi.input.messages.length, 2);
  assert.deepEqual(openAi.preferred_output, sample.chosen);
  assert.deepEqual(openAi.non_preferred_output, sample.rejected);

  const roundTrip = openAiDpoToTrlPreference(openAi);
  assert.deepEqual(roundTrip, sample);
});

test("export package builder handles homogeneous & mixed SFT+DPO releases with Croissant 1.0 + RAI 1.0 jsonPath conformance (Finding #9)", () => {
  const now = Date.UTC(2026, 11, 6, 10, 0, 0);
  const definition = {
    id: "ds-1", workspace: "default", name: "Sales Preferences", description: "Edited drafts",
    kinds: ["trajectories" as const, "preference_pairs" as const, "eval_set" as const], apps: ["copilot"], departments: ["sales"],
    excludedProviders: ["openai"], deidentificationRules: DEFAULT_DEIDENTIFICATION_RULES,
    ontologyVersion: 3, version: 1, createdAt: now, createdBy: "ada", updatedAt: now, updatedBy: "ada",
  };
  const release: LearningRelease = {
    id: "rel-1", workspace: "default", datasetId: "ds-1", releaseNumber: 1, status: "approved",
    definitionSnapshot: definition, ontologyVersion: 3, deidentificationRules: DEFAULT_DEIDENTIFICATION_RULES,
    consentState: { structureCaptureDefault: true, contentCaptureEnabledScopes: [{ scopeType: "department", scopeId: "sales", app: "*" }], optedOutUsersExcluded: 1, erasedUsersExcluded: 0 },
    stats: { totalCandidates: 5, includedCount: 3, excludedByProvider: 1, excludedByAudience: 1, excludedByHoldOrDeletion: 0, excludedBySensitivity: 1, excludedByOptOutOrErasure: 0, approvedSamples: 3, rejectedSamples: 0, pendingSamples: 0 },
    reviewers: [{ userId: "ada", name: "Ada", reviewedAt: now }], createdAt: now, createdBy: "ada", approvedAt: now,
  };
  const dpoSample = deidentifySamplePayload({
    format: "trl_dpo",
    prompt: [{ role: "user", content: "Draft renewal email for Alice Johnson at $10,000." }],
    chosen: [{ role: "assistant", content: "Concise approved draft for Alice Johnson ($10,000)." }],
    rejected: [{ role: "assistant", content: "Verbose initial draft for Alice Johnson ($10,000)." }],
  }, { rules: DEFAULT_DEIDENTIFICATION_RULES });

  const sftSample: LearningReleaseSample = {
    id: "s-0", workspace: "default", releaseId: "rel-1", sampleKind: "trajectories", sourceApp: "copilot",
    sourceDepartmentId: "sales", captureMode: "structure_only",
    payload: { format: "trl_sft", messages: [{ role: "user", content: "Plan workflow." }, { role: "assistant", content: "Call drive.file.read." }] },
    placeholders: {}, reviewStatus: "approved", reviewedBy: "ada", reviewedAt: now, createdAt: now,
  };
  const prefSample: LearningReleaseSample = {
    id: "s-1", workspace: "default", releaseId: "rel-1", sampleKind: "preference_pairs", sourceApp: "copilot",
    sourceDepartmentId: "sales", captureMode: "content", payload: dpoSample.value, placeholders: dpoSample.placeholders,
    reviewStatus: "approved", reviewedBy: "ada", reviewedAt: now, createdAt: now,
  };
  const evalSample: LearningReleaseSample = {
    id: "s-2", workspace: "default", releaseId: "rel-1", sampleKind: "eval_set", sourceApp: "copilot",
    sourceDepartmentId: "sales", captureMode: "content",
    payload: { format: "trl_sft", messages: [{ role: "user", content: "Summarize contract." }, { role: "assistant", content: "Signed contract summary." }], expected: "Signed contract summary." },
    placeholders: {}, reviewStatus: "approved", reviewedBy: "ada", reviewedAt: now, createdAt: now,
  };

  // 1. Mixed SFT + DPO release under TRL JSONL splits into homogeneous files (`train_sft.jsonl`, `train_preferences.jsonl`, `eval_sft.jsonl`)
  const mixedPkg = buildLearningExportPackage(release, [sftSample, prefSample, evalSample], "trl_jsonl", now);
  const mixedMap = new Map(mixedPkg.files.map((f) => [f.path, f.bytes]));
  assert.deepEqual(validateLearningExportPackage(mixedMap, "trl_jsonl"), { valid: true, errors: [] });
  assert.ok(mixedMap.has("train_sft.jsonl"), "Mixed TRL release must emit separate homogeneous train_sft.jsonl");
  assert.ok(mixedMap.has("train_preferences.jsonl"), "Mixed TRL release must emit separate homogeneous train_preferences.jsonl");
  assert.ok(mixedMap.has("eval_sft.jsonl"), "Mixed TRL release must emit eval_sft.jsonl");
  assert.ok(!mixedMap.has("train.jsonl"), "Mixed TRL release must NOT mix SFT and DPO in one train.jsonl");

  const croissant = JSON.parse(Buffer.from(mixedMap.get("croissant.json")!).toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(croissant.conformsTo, ["http://mlcommons.org/croissant/1.0", "http://mlcommons.org/croissant/RAI/1.0"]);
  const dist = croissant.distribution as { encodingFormat: string }[];
  assert.ok(dist.every((d) => d.encodingFormat === "application/jsonlines"));
  const rs = croissant.recordSet as { field: { source: { extract: { jsonPath: string } } }[] }[];
  assert.ok(rs.every((r) => r.field.every((f) => f.source.extract.jsonPath.startsWith("$."))));
  const readme = Buffer.from(mixedMap.get("README.md")!).toString("utf8");
  assert.ok(readme.includes("config_name: sft") && readme.includes("config_name: preferences"));

  // 2. Homogeneous preference-only TRL + OpenAI DPO packages keep `train.jsonl` and round-trip losslessly
  const trlPrefPkg = buildLearningExportPackage(release, [prefSample], "trl_jsonl", now);
  const trlPrefMap = new Map(trlPrefPkg.files.map((f) => [f.path, f.bytes]));
  assert.deepEqual(validateLearningExportPackage(trlPrefMap, "trl_jsonl"), { valid: true, errors: [] });
  assert.ok(trlPrefMap.has("train.jsonl"));

  const openAiPkg = buildLearningExportPackage(release, [prefSample], "openai_dpo", now);
  const openAiMap = new Map(openAiPkg.files.map((f) => [f.path, f.bytes]));
  assert.deepEqual(validateLearningExportPackage(openAiMap, "openai_dpo"), { valid: true, errors: [] });
  const openAiRow = JSON.parse(Buffer.from(openAiMap.get("train.jsonl")!).toString("utf8").trim());
  const trlRow = JSON.parse(Buffer.from(trlPrefMap.get("train.jsonl")!).toString("utf8").trim());
  assert.deepEqual(openAiDpoToTrlPreference(openAiRow), trlRow);

  // 3. Validator catches tampered data file checksums
  const tampered = new Map(trlPrefMap);
  tampered.set("train.jsonl", Buffer.from("{\"messages\":[]}\n", "utf8"));
  const tamperedCheck = validateLearningExportPackage(tampered, "trl_jsonl");
  assert.equal(tamperedCheck.valid, false);
  assert.ok(tamperedCheck.errors.some((e) => e.includes("SHA-256 mismatch") || e.includes("sha256 mismatch")));
});
