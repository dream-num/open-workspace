import { createHash } from "node:crypto";
import {
  trlPreferenceToOpenAiDpo,
  type LearningExportFormat, type LearningRelease, type LearningReleaseSample,
  type OpenAiDpoSample, type TrlConversationalSample, type TrlPreferenceSample,
} from "@open-workspace/core/learning";

/*
 * Standard Learning Dataset Export Packaging (BP54, D.4):
 * - Hugging Face TRL JSONL (`train.jsonl` / `eval.jsonl`, or homogeneous `train_sft.jsonl` + `train_preferences.jsonl` when mixed):
 *     * SFT / trajectories: `{ messages: [{ role, content, tool_calls? }] }`
 *     * Preference pairs (TRL DPO): `{ prompt, chosen, rejected }`
 * - Lossless OpenAI-style DPO format (`{ input: { messages }, preferred_output, non_preferred_output }`)
 * - MLCommons Croissant 1.0 + Croissant-RAI 1.0 metadata (`croissant.json`)
 * - Hugging Face Dataset Card (`README.md` with YAML front matter)
 * - SHA-256 checksum manifest (`SHA256SUMS.txt`)
 */

export interface PackagedExportFile {
  path: string;
  contentType: string;
  bytes: Uint8Array;
  sha256: string;
}

export interface BuiltExportPackage {
  files: PackagedExportFile[];
  checksums: Record<string, string>;
  croissant: Record<string, unknown>;
  datasetCard: string;
}

const CROISSANT_SPEC = "http://mlcommons.org/croissant/1.0";
const CROISSANT_RAI_SPEC = "http://mlcommons.org/croissant/RAI/1.0";
const JSONL_MIME = "application/jsonlines";

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => Buffer.from(text, "utf8");

function sizeCategory(count: number): string {
  if (count < 1_000) return "n<1K";
  if (count < 10_000) return "1K<n<10K";
  if (count < 100_000) return "10K<n<100K";
  if (count < 1_000_000) return "100K<n<1M";
  return "n>1M";
}

function serializeSample(sample: LearningReleaseSample, format: LearningExportFormat): Record<string, unknown> {
  if (sample.payload.format === "trl_dpo") {
    const trl: TrlPreferenceSample = {
      prompt: sample.payload.prompt,
      chosen: sample.payload.chosen,
      rejected: sample.payload.rejected,
    };
    if (format === "openai_dpo") {
      const openai: OpenAiDpoSample = trlPreferenceToOpenAiDpo(trl);
      return openai as unknown as Record<string, unknown>;
    }
    return trl as unknown as Record<string, unknown>;
  }
  if (format === "openai_dpo") {
    const prompt = sample.payload.messages.filter((m) => m.role !== "assistant");
    const assistant = sample.payload.messages.filter((m) => m.role === "assistant");
    const fallbackPrompt = prompt.length ? prompt : [{ role: "user" as const, content: "Follow workspace workflow." }];
    const fallbackAssistant = assistant.length ? assistant : [{ role: "assistant" as const, content: "" }];
    return {
      input: { messages: fallbackPrompt },
      preferred_output: fallbackAssistant,
      non_preferred_output: [{ role: "assistant", content: "" }],
    };
  }
  const sft: TrlConversationalSample = {
    messages: sample.payload.messages,
  };
  return sft as unknown as Record<string, unknown>;
}

type SampleShape = "trl_sft" | "trl_dpo" | "openai_dpo";

function buildRecordSetFields(fileId: string, sampleShape: SampleShape) {
  if (sampleShape === "trl_dpo") {
    return [
      { "@type": "cr:Field", "@id": `${fileId}/prompt`, name: "prompt", description: "Explicit conversational prompt messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.prompt" } } },
      { "@type": "cr:Field", "@id": `${fileId}/chosen`, name: "chosen", description: "Preferred conversational completion messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.chosen" } } },
      { "@type": "cr:Field", "@id": `${fileId}/rejected`, name: "rejected", description: "Non-preferred conversational completion messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.rejected" } } },
    ];
  }
  if (sampleShape === "openai_dpo") {
    return [
      { "@type": "cr:Field", "@id": `${fileId}/input`, name: "input", description: "Input conversation object containing messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.input" } } },
      { "@type": "cr:Field", "@id": `${fileId}/preferred_output`, name: "preferred_output", description: "Preferred assistant output messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.preferred_output" } } },
      { "@type": "cr:Field", "@id": `${fileId}/non_preferred_output`, name: "non_preferred_output", description: "Non-preferred assistant output messages", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.non_preferred_output" } } },
    ];
  }
  return [
    { "@type": "cr:Field", "@id": `${fileId}/messages`, name: "messages", description: "TRL conversational messages array including roles and optional tool_calls", dataType: "sc:Text", source: { fileObject: { "@id": fileId }, extract: { jsonPath: "$.messages" } } },
  ];
}

interface DataFileSpec {
  path: string;
  id: string;
  configName: string;
  split: "train" | "eval";
  samples: readonly LearningReleaseSample[];
  shape: SampleShape;
}

export function buildLearningExportPackage(
  release: LearningRelease,
  approvedSamples: readonly LearningReleaseSample[],
  format: LearningExportFormat,
  generatedAt: number,
): BuiltExportPackage {
  const trainSamples = approvedSamples.filter((s) => s.sampleKind !== "eval_set");
  const evalSamples = approvedSamples.filter((s) => s.sampleKind === "eval_set");

  const dataFiles: DataFileSpec[] = [];
  const hasAnySft = approvedSamples.some((s) => s.payload.format === "trl_sft");
  const hasAnyDpo = approvedSamples.some((s) => s.payload.format === "trl_dpo");
  const mixedTrl = format === "trl_jsonl" && hasAnySft && hasAnyDpo;

  const pushSplit = (split: "train" | "eval", list: readonly LearningReleaseSample[], forceWhenEmpty: boolean) => {
    if (!list.length && !forceWhenEmpty) return;
    if (format === "openai_dpo") {
      dataFiles.push({ path: `${split}.jsonl`, id: `${split}-jsonl`, configName: "default", split, samples: list, shape: "openai_dpo" });
      return;
    }
    if (mixedTrl) {
      const sft = list.filter((s) => s.payload.format === "trl_sft");
      const dpo = list.filter((s) => s.payload.format === "trl_dpo");
      if (sft.length) {
        dataFiles.push({ path: `${split}_sft.jsonl`, id: `${split}-sft-jsonl`, configName: "sft", split, samples: sft, shape: "trl_sft" });
      }
      if (dpo.length) {
        dataFiles.push({ path: `${split}_preferences.jsonl`, id: `${split}-preferences-jsonl`, configName: "preferences", split, samples: dpo, shape: "trl_dpo" });
      }
      return;
    }
    const shape: SampleShape = list.length > 0 && list.every((s) => s.payload.format === "trl_dpo") ? "trl_dpo" : "trl_sft";
    dataFiles.push({ path: `${split}.jsonl`, id: `${split}-jsonl`, configName: "default", split, samples: list, shape });
  };

  pushSplit("train", trainSamples, evalSamples.length === 0);
  pushSplit("eval", evalSamples, false);

  const packaged: PackagedExportFile[] = [];
  for (const df of dataFiles) {
    const lines = df.samples.map((sample) => JSON.stringify(serializeSample(sample, format)));
    const text = lines.length ? `${lines.join("\n")}\n` : "";
    const bytes = utf8(text);
    packaged.push({ path: df.path, contentType: JSONL_MIME, bytes, sha256: sha256Hex(bytes) });
  }

  const deidRules = release.deidentificationRules;
  const activePlaceholders = [
    deidRules.replacePerson ? "Person->[PERSON_N]" : null,
    deidRules.replaceMoney ? "Money->[MONEY_N]" : null,
    deidRules.replaceIdentifier ? "Identifier->[ID_N]" : null,
    ...(deidRules.customTypes ?? []).map((t) => `${t}->[CUSTOM_N]`),
  ].filter(Boolean).join(", ");

  const publishedIso = new Date(generatedAt).toISOString();
  const distribution = dataFiles.map((df) => {
    const file = packaged.find((p) => p.path === df.path)!;
    return {
      "@type": "cr:FileObject",
      "@id": df.id,
      name: df.path,
      description: `${df.split} split (${df.shape}) in ${format === "openai_dpo" ? "OpenAI DPO" : "Hugging Face TRL"} JSONL format`,
      contentUrl: df.path,
      encodingFormat: JSONL_MIME,
      sha256: file.sha256,
      contentSize: `${file.bytes.byteLength} B`,
    };
  });

  const recordSet = dataFiles.map((df) => ({
    "@type": "cr:RecordSet",
    "@id": `${df.id}-records`,
    name: `${df.id.replace(/-/g, "_")}_records`,
    description: `${df.split} ${df.shape} records (${df.samples.length} human-reviewed samples)`,
    field: buildRecordSetFields(df.id, df.shape),
  }));

  const croissant: Record<string, unknown> = {
    "@context": {
      "@language": "en",
      "@vocab": "https://schema.org/",
      citeAs: "cr:citeAs",
      column: "cr:column",
      conformsTo: "dct:conformsTo",
      cr: "http://mlcommons.org/croissant/",
      rai: "http://mlcommons.org/croissant/RAI/",
      data: { "@id": "cr:data", "@type": "@json" },
      dataType: { "@id": "cr:dataType", "@type": "@vocab" },
      dct: "http://purl.org/dc/terms/",
      examples: { "@id": "cr:examples", "@type": "@json" },
      extract: "cr:extract",
      field: "cr:field",
      fileObject: "cr:fileObject",
      fileProperty: "cr:fileProperty",
      fileSet: "cr:fileSet",
      format: "cr:format",
      includes: "cr:includes",
      isLiveDataset: "cr:isLiveDataset",
      jsonPath: "cr:jsonPath",
      key: "cr:key",
      md5: "cr:md5",
      parentField: "cr:parentField",
      path: "cr:path",
      recordSet: "cr:recordSet",
      references: "cr:references",
      regex: "cr:regex",
      repeated: "cr:repeated",
      replace: "cr:replace",
      sc: "https://schema.org/",
      separator: "cr:separator",
      source: "cr:source",
      subField: "cr:subField",
      transform: "cr:transform",
      wd: "https://www.wikidata.org/wiki/",
    },
    "@type": "sc:Dataset",
    conformsTo: [CROISSANT_SPEC, CROISSANT_RAI_SPEC],
    name: release.definitionSnapshot.name,
    description: release.definitionSnapshot.description || `Organization learning dataset release #${release.releaseNumber} (${release.definitionSnapshot.kinds.join(", ")})`,
    version: `${release.releaseNumber}.0.0`,
    datePublished: publishedIso,
    license: "https://spdx.org/licenses/LicenseRef-Organization-Internal",
    isLiveDataset: false,
    creator: {
      "@type": "sc:Organization",
      name: `Open Workspace (${release.workspace})`,
    },
    keywords: ["open-workspace", "trl", "croissant-rai", ...release.definitionSnapshot.kinds],
    distribution,
    recordSet,
    // Croissant Responsible AI (RAI 1.0) provenance fields
    "rai:dataCollection": `Collected within Open Workspace organization "${release.workspace}". Structure-only capture default ON; content capture OFF by default and enabled only for explicitly opted-in scopes (${release.consentState.contentCaptureEnabledScopes.length} configured).`,
    "rai:dataCollectionType": ["Direct"],
    "rai:dataPreprocessingProtocol": `Ontology-type de-identification applied (ontology version ${release.ontologyVersion}; rules: ${activePlaceholders || "none"}). Filtered to org-wide audience or structure-only behavior; excluded providers [${release.definitionSnapshot.excludedProviders.join(", ")}]; excluded BP21 legal holds/deleted sources (${release.stats.excludedByHoldOrDeletion}), BP30 restricted sensitivity labels (${release.stats.excludedBySensitivity}), restricted audiences (${release.stats.excludedByAudience}), and opted-out/erased users (${release.stats.excludedByOptOutOrErasure}).`,
    "rai:dataAnnotationProtocol": `Human review queue completed prior to release approval. ${release.reviewers.length} reviewer(s) inspected samples; ${approvedSamples.length} approved sample(s) included (${release.stats.rejectedSamples} rejected).`,
    "rai:personalSensitiveInformation": `Direct identifiers, monetary values and personal names replaced with deterministic typed placeholders (${activePlaceholders || "structure-only"}). Raw PII and lookup maps are excluded from the package.`,
    "rai:dataUseCases": "Training, preference optimization, and side-by-side evaluation of models owned and operated solely by this organization.",
    "rai:dataLimitations": "Facts remain in the live knowledge graph and are retrieved at query time. Already-exported datasets require external model retraining if a contributor later requests erasure.",
    "rai:dataBiases": "Reflects only opted-in workflows, apps, and departments included in the dataset definition.",
    openWorkspaceProvenance: {
      workspace: release.workspace,
      datasetId: release.datasetId,
      releaseId: release.id,
      releaseNumber: release.releaseNumber,
      exportFormat: format,
      ontologyVersion: release.ontologyVersion,
      deidentificationRules: release.deidentificationRules,
      consentState: release.consentState,
      periodStart: release.periodStart ?? null,
      periodEnd: release.periodEnd ?? null,
      excludedProviders: release.definitionSnapshot.excludedProviders,
      reviewerCount: release.reviewers.length,
    },
  };

  const croissantBytes = utf8(`${JSON.stringify(croissant, null, 2)}\n`);
  packaged.push({ path: "croissant.json", contentType: "application/ld+json", bytes: croissantBytes, sha256: sha256Hex(croissantBytes) });

  // Group YAML configs by configName so Hugging Face `datasets.load_dataset` loads each homogeneous schema cleanly.
  const configMap = new Map<string, DataFileSpec[]>();
  for (const df of dataFiles) {
    const arr = configMap.get(df.configName) ?? [];
    arr.push(df);
    configMap.set(df.configName, arr);
  }
  const configsYaml = [...configMap.entries()]
    .map(([configName, entries]) => {
      const filesYaml = entries.map((df) => `      - split: ${df.split}\n        path: ${df.path}`).join("\n");
      return `  - config_name: ${configName}\n    data_files:\n${filesYaml}`;
    })
    .join("\n");
  const tagsYaml = ["open-workspace", "croissant", "trl", format, ...release.definitionSnapshot.kinds]
    .map((tag) => `  - ${tag}`)
    .join("\n");

  const datasetCard = `---
license: other
task_categories:
  - text-generation
size_categories:
  - ${sizeCategory(approvedSamples.length)}
tags:
${tagsYaml}
configs:
${configsYaml}
---

# ${release.definitionSnapshot.name} (Release v${release.releaseNumber})

${release.definitionSnapshot.description || "Organization-owned learning dataset exported from Open Workspace."}

## Dataset Summary

- **Workspace:** \`${release.workspace}\`
- **Dataset ID:** \`${release.datasetId}\`
- **Release ID:** \`${release.id}\` (v${release.releaseNumber})
- **Format:** \`${format}\`
- **Kinds:** ${release.definitionSnapshot.kinds.join(", ")}
- **Approved samples:** ${approvedSamples.length}
- **Ontology version:** ${release.ontologyVersion}
- **Published:** ${publishedIso}

## Governance, De-identification & Consent

- **De-identification rules:** ${activePlaceholders || "structure-only"}
- **Structure-only capture default:** ${release.consentState.structureCaptureDefault ? "Enabled" : "Disabled"}
- **Content capture enabled scopes:** ${release.consentState.contentCaptureEnabledScopes.length}
- **Excluded providers:** ${release.definitionSnapshot.excludedProviders.length ? release.definitionSnapshot.excludedProviders.join(", ") : "None"}
- **Human reviewers:** ${release.reviewers.length}
- **Build exclusions:** provider=${release.stats.excludedByProvider}, audience=${release.stats.excludedByAudience}, holds/deleted=${release.stats.excludedByHoldOrDeletion}, sensitivity=${release.stats.excludedBySensitivity}, opt-out/erasure=${release.stats.excludedByOptOutOrErasure}
`;

  const cardBytes = utf8(datasetCard);
  packaged.push({ path: "README.md", contentType: "text/markdown", bytes: cardBytes, sha256: sha256Hex(cardBytes) });

  const checksums: Record<string, string> = {};
  for (const file of packaged) checksums[file.path] = file.sha256;
  const sumsText = `${packaged.map((f) => `${f.sha256}  ${f.path}`).join("\n")}\n`;
  const sumsBytes = utf8(sumsText);
  packaged.push({ path: "SHA256SUMS.txt", contentType: "text/plain", bytes: sumsBytes, sha256: sha256Hex(sumsBytes) });

  return { files: packaged, checksums, croissant, datasetCard };
}

export interface CroissantValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Strict structural validator for MLCommons Croissant 1.0 + Croissant-RAI 1.0 metadata
 * and accompanying homogeneous TRL/OpenAI JSONL data files + SHA256SUMS manifest.
 */
export function validateLearningExportPackage(
  files: ReadonlyMap<string, Uint8Array>,
  expectedFormat?: LearningExportFormat,
): CroissantValidationResult {
  const errors: string[] = [];
  const croissantRaw = files.get("croissant.json");
  const readmeRaw = files.get("README.md");
  const sumsRaw = files.get("SHA256SUMS.txt");

  if (!croissantRaw) errors.push("Missing croissant.json.");
  if (!readmeRaw) errors.push("Missing README.md dataset card.");
  if (!sumsRaw) errors.push("Missing SHA256SUMS.txt checksum manifest.");

  // 1. Verify README.md YAML front matter
  if (readmeRaw) {
    const readme = Buffer.from(readmeRaw).toString("utf8");
    if (!readme.startsWith("---\n") || !readme.includes("\n---\n")) {
      errors.push("README.md is missing YAML front matter delimiters.");
    } else {
      const fm = readme.slice(4, readme.indexOf("\n---\n"));
      for (const requiredKey of ["license:", "task_categories:", "size_categories:", "configs:"]) {
        if (!fm.includes(requiredKey)) errors.push(`README.md front matter missing "${requiredKey}".`);
      }
    }
  }

  // 2. Verify SHA256SUMS.txt
  if (sumsRaw) {
    const lines = Buffer.from(sumsRaw).toString("utf8").trim().split("\n").filter(Boolean);
    if (!lines.length) errors.push("SHA256SUMS.txt is empty.");
    for (const line of lines) {
      const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
      if (!match) {
        errors.push(`Malformed SHA256SUMS.txt line: ${line}`);
        continue;
      }
      const [, expectedHash, filename] = match;
      const content = files.get(filename);
      if (!content) {
        errors.push(`SHA256SUMS.txt references missing file "${filename}".`);
      } else {
        const actualHash = sha256Hex(content);
        if (actualHash !== expectedHash) errors.push(`SHA-256 mismatch for "${filename}": expected ${expectedHash}, got ${actualHash}.`);
      }
    }
  }

  // 3. Verify Croissant 1.0 + Croissant-RAI 1.0 JSON-LD
  if (croissantRaw) {
    try {
      const doc = JSON.parse(Buffer.from(croissantRaw).toString("utf8")) as Record<string, unknown>;
      const ctx = doc["@context"] as Record<string, unknown> | undefined;
      if (!ctx || ctx.cr !== "http://mlcommons.org/croissant/" || ctx.rai !== "http://mlcommons.org/croissant/RAI/" || ctx["@vocab"] !== "https://schema.org/") {
        errors.push("croissant.json @context must define schema.org @vocab, cr, and rai namespaces.");
      }
      if (doc["@type"] !== "sc:Dataset") errors.push("croissant.json @type must be sc:Dataset.");
      const conforms = Array.isArray(doc.conformsTo) ? doc.conformsTo : [doc.conformsTo];
      if (!conforms.includes(CROISSANT_SPEC) || !conforms.includes(CROISSANT_RAI_SPEC)) {
        errors.push("croissant.json conformsTo must include both Croissant 1.0 and Croissant-RAI 1.0.");
      }
      if (typeof doc.name !== "string" || !doc.name.trim()) errors.push("croissant.json missing dataset name.");
      if (typeof doc.description !== "string" || !doc.description.trim()) errors.push("croissant.json missing description.");

      for (const raiField of [
        "rai:dataCollection",
        "rai:dataPreprocessingProtocol",
        "rai:dataAnnotationProtocol",
        "rai:personalSensitiveInformation",
      ]) {
        if (typeof doc[raiField] !== "string" || !(doc[raiField] as string).trim()) {
          errors.push(`croissant.json missing required Croissant-RAI field "${raiField}".`);
        }
      }

      const dist = Array.isArray(doc.distribution) ? doc.distribution as Record<string, unknown>[] : [];
      if (!dist.length) errors.push("croissant.json distribution must contain at least one cr:FileObject.");
      const distIds = new Set<string>();
      const fileShapes = new Map<string, SampleShape>();
      for (const item of dist) {
        if (item["@type"] !== "cr:FileObject") errors.push("distribution entry missing @type cr:FileObject.");
        if (item.encodingFormat !== JSONL_MIME) errors.push(`distribution FileObject "${String(item["@id"])}" must use encodingFormat "${JSONL_MIME}".`);
        const id = String(item["@id"] ?? "");
        const contentUrl = String(item.contentUrl ?? "");
        const hash = String(item.sha256 ?? "");
        if (!id) errors.push("distribution FileObject missing @id.");
        else distIds.add(id);
        const bytes = files.get(contentUrl);
        if (!bytes) {
          errors.push(`distribution FileObject "${id}" points to missing contentUrl "${contentUrl}".`);
        } else {
          if (sha256Hex(bytes) !== hash) errors.push(`distribution FileObject "${id}" sha256 mismatch.`);
          // Validate JSONL lines AND verify every file is strictly homogeneous so `datasets.load_dataset` parses cleanly.
          const lines = Buffer.from(bytes).toString("utf8").split("\n").filter((l) => l.trim().length > 0);
          let observedShape: SampleShape | undefined;
          for (let i = 0; i < lines.length; i++) {
            try {
              const row = JSON.parse(lines[i]) as Record<string, unknown>;
              let lineShape: SampleShape | undefined;
              if (expectedFormat === "openai_dpo") {
                const inp = row.input as { messages?: unknown } | undefined;
                if (inp && Array.isArray(inp.messages) && Array.isArray(row.preferred_output) && Array.isArray(row.non_preferred_output)) {
                  lineShape = "openai_dpo";
                } else {
                  errors.push(`${contentUrl}:${i + 1} is not a valid OpenAI DPO record.`);
                }
              } else {
                const isSft = Array.isArray(row.messages);
                const isDpo = Array.isArray(row.prompt) && Array.isArray(row.chosen) && Array.isArray(row.rejected);
                if (isSft && !isDpo) lineShape = "trl_sft";
                else if (isDpo && !isSft) lineShape = "trl_dpo";
                else errors.push(`${contentUrl}:${i + 1} does not match TRL SFT (messages) or TRL DPO (prompt/chosen/rejected) schema.`);
              }
              if (lineShape) {
                if (observedShape && observedShape !== lineShape) {
                  errors.push(`${contentUrl}:${i + 1} mixes schemas (${observedShape} vs ${lineShape}) in one JSONL file.`);
                }
                observedShape = lineShape;
              }
            } catch {
              errors.push(`${contentUrl}:${i + 1} is not valid JSON.`);
            }
          }
          if (observedShape) fileShapes.set(id, observedShape);
        }
      }

      const recordSets = Array.isArray(doc.recordSet) ? doc.recordSet as Record<string, unknown>[] : [];
      if (!recordSets.length) errors.push("croissant.json recordSet must contain at least one cr:RecordSet.");
      for (const rs of recordSets) {
        if (rs["@type"] !== "cr:RecordSet") errors.push("recordSet entry missing @type cr:RecordSet.");
        const fields = Array.isArray(rs.field) ? rs.field as Record<string, unknown>[] : [];
        if (!fields.length) errors.push(`recordSet "${String(rs["@id"])}" has no fields.`);
        for (const field of fields) {
          const source = field.source as { fileObject?: { "@id"?: string }; extract?: { jsonPath?: string } } | undefined;
          const refId = source?.fileObject?.["@id"];
          if (!refId || !distIds.has(refId)) {
            errors.push(`recordSet field "${String(field["@id"])}" references unknown distribution FileObject "${String(refId)}".`);
          }
          if (typeof source?.extract?.jsonPath !== "string" || !source.extract.jsonPath.startsWith("$.")) {
            errors.push(`recordSet field "${String(field["@id"])}" must use extract.jsonPath for JSONL.`);
          }
        }
      }
    } catch (error) {
      errors.push(`croissant.json parse error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { valid: errors.length === 0, errors };
}
