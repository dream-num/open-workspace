import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_DEIDENTIFICATION_RULES, openAiDpoToTrlPreference, trlPreferenceToOpenAiDpo,
  type LearningRelease, type LearningReleaseSample, type TrlPreferenceSample,
} from "@open-workspace/core/learning";
import { deidentifySamplePayload, deidentifyText } from "./learning-deidentify.ts";
import { buildLearningExportPackage, validateLearningExportPackage } from "./learning-export-format.ts";

test("ontology-type de-identification masks Person, Money, Identifier and custom org types deterministically", () => {
  const input = [
    "Dear Alice Johnson, please approve invoice INV-2026-0091 for $12,500.00.",
    "Contact alice.johnson@acme.test or 415-555-0192. Alice Johnson also confirmed 450 EUR with Dr. Bob Smith (SSN 123-45-6789).",
    "org.Customer: Acme Global Ltd.",
  ].join(" ");

  const result = deidentifyText(input, {
    rules: { ...DEFAULT_DEIDENTIFICATION_RULES, customTypes: ["org.Customer"] },
    knownPeople: [{ name: "Alice Johnson", email: "alice.johnson@acme.test" }],
    ontologyTypes: ["Person", "Document", "Money", "org.Customer"],
  });

  // Raw PII never survives
  for (const forbidden of ["Alice Johnson", "Bob Smith", "alice.johnson@acme.test", "$12,500.00", "450 EUR", "INV-2026-0091", "415-555-0192", "123-45-6789", "Acme Global Ltd"]) {
    assert.ok(!result.value.includes(forbidden), `Expected "${forbidden}" to be masked in: ${result.value}`);
  }
  // Repeated occurrences map to the exact same placeholder
  const person1Matches = result.value.match(/\[PERSON_1\]/g) ?? [];
  assert.equal(person1Matches.length, 2, `Alice Johnson should consistently map to [PERSON_1]: ${result.value}`);
  assert.ok(result.value.includes("[PERSON_2]"));
  assert.ok(result.value.includes("[MONEY_1]"));
  assert.ok(result.value.includes("[MONEY_2]"));
  assert.ok(result.value.includes("[ID_1]"));
  assert.ok(result.value.includes("[CUSTOMER_1]"));
  assert.equal(result.placeholders.Person, 2);
  assert.equal(result.placeholders.Money, 2);
  assert.ok(result.placeholders.Identifier >= 4);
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

test("export package builder generates valid TRL JSONL, OpenAI DPO, Croissant 1.0 + RAI 1.0, HF Dataset Card and SHA256SUMS", () => {
  const now = Date.UTC(2026, 11, 6, 10, 0, 0);
  const definition = {
    id: "ds-1", workspace: "default", name: "Sales Preferences", description: "Edited drafts",
    kinds: ["preference_pairs" as const, "eval_set" as const], apps: ["copilot"], departments: ["sales"],
    excludedProviders: ["openai"], deidentificationRules: DEFAULT_DEIDENTIFICATION_RULES,
    ontologyVersion: 3, version: 1, createdAt: now, createdBy: "ada", updatedAt: now, updatedBy: "ada",
  };
  const release: LearningRelease = {
    id: "rel-1", workspace: "default", datasetId: "ds-1", releaseNumber: 1, status: "approved",
    definitionSnapshot: definition, ontologyVersion: 3, deidentificationRules: DEFAULT_DEIDENTIFICATION_RULES,
    consentState: { structureCaptureDefault: true, contentCaptureEnabledScopes: [{ scopeType: "department", scopeId: "sales", app: "*" }], optedOutUsersExcluded: 1, erasedUsersExcluded: 0 },
    stats: { totalCandidates: 5, includedCount: 2, excludedByProvider: 1, excludedByAudience: 1, excludedByHoldOrDeletion: 0, excludedBySensitivity: 1, excludedByOptOutOrErasure: 0, approvedSamples: 2, rejectedSamples: 0, pendingSamples: 0 },
    reviewers: [{ userId: "ada", name: "Ada", reviewedAt: now }], createdAt: now, createdBy: "ada", approvedAt: now,
  };
  const dpoSample = deidentifySamplePayload({
    format: "trl_dpo",
    prompt: [{ role: "user", content: "Draft renewal email for Alice Johnson at $10,000." }],
    chosen: [{ role: "assistant", content: "Concise approved draft for Alice Johnson ($10,000)." }],
    rejected: [{ role: "assistant", content: "Verbose initial draft for Alice Johnson ($10,000)." }],
  }, { rules: DEFAULT_DEIDENTIFICATION_RULES });

  const samples: LearningReleaseSample[] = [
    {
      id: "s-1", workspace: "default", releaseId: "rel-1", sampleKind: "preference_pairs", sourceApp: "copilot",
      sourceDepartmentId: "sales", captureMode: "content", payload: dpoSample.value, placeholders: dpoSample.placeholders,
      reviewStatus: "approved", reviewedBy: "ada", reviewedAt: now, createdAt: now,
    },
    {
      id: "s-2", workspace: "default", releaseId: "rel-1", sampleKind: "eval_set", sourceApp: "copilot",
      sourceDepartmentId: "sales", captureMode: "content",
      payload: { format: "trl_sft", messages: [{ role: "user", content: "Summarize contract." }, { role: "assistant", content: "Signed contract summary." }], expected: "Signed contract summary." },
      placeholders: {}, reviewStatus: "approved", reviewedBy: "ada", reviewedAt: now, createdAt: now,
    },
  ];

  // 1. TRL JSONL package validates strictly
  const trlPkg = buildLearningExportPackage(release, samples, "trl_jsonl", now);
  const trlMap = new Map(trlPkg.files.map((f) => [f.path, f.bytes]));
  const trlCheck = validateLearningExportPackage(trlMap, "trl_jsonl");
  assert.deepEqual(trlCheck, { valid: true, errors: [] });
  assert.ok(trlMap.has("train.jsonl"));
  assert.ok(trlMap.has("eval.jsonl"));
  assert.ok(trlMap.has("croissant.json"));
  assert.ok(trlMap.has("README.md"));
  assert.ok(trlMap.has("SHA256SUMS.txt"));

  // Verify Croissant-RAI ontology version & consent state
  const croissant = JSON.parse(Buffer.from(trlMap.get("croissant.json")!).toString("utf8")) as Record<string, unknown>;
  assert.equal(croissant.conformsTo, "http://mlcommons.org/croissant/1.0");
  assert.match(String(croissant["rai:dataPreprocessingProtocol"]), /ontology version 3/);
  assert.match(String(croissant["rai:dataAnnotationProtocol"]), /1 reviewer\(s\)/);

  // 2. OpenAI DPO package validates strictly and round-trips losslessly
  const openAiPkg = buildLearningExportPackage(release, [samples[0]], "openai_dpo", now);
  const openAiMap = new Map(openAiPkg.files.map((f) => [f.path, f.bytes]));
  const openAiCheck = validateLearningExportPackage(openAiMap, "openai_dpo");
  assert.deepEqual(openAiCheck, { valid: true, errors: [] });
  const openAiRow = JSON.parse(Buffer.from(openAiMap.get("train.jsonl")!).toString("utf8").trim());
  const trlRow = JSON.parse(Buffer.from(trlMap.get("train.jsonl")!).toString("utf8").trim());
  assert.deepEqual(openAiDpoToTrlPreference(openAiRow), trlRow);

  // 3. Validator catches tampered data file checksums
  const tampered = new Map(trlMap);
  tampered.set("train.jsonl", Buffer.from("{\"messages\":[]}\n", "utf8"));
  const tamperedCheck = validateLearningExportPackage(tampered, "trl_jsonl");
  assert.equal(tamperedCheck.valid, false);
  assert.ok(tamperedCheck.errors.some((e) => e.includes("SHA-256 mismatch") || e.includes("sha256 mismatch")));
});
