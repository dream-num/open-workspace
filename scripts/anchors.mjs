// Verifies Z.17 E.9 (three-piece PassageAnchor completeness), E.10 (live W3C Web Annotation mapping),
// and E.12 (shrinking legacy citation/provenance shapes inventory).
//
// Usage: node --experimental-strip-types --no-warnings=ExperimentalWarning scripts/anchors.mjs [root]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LEGACY_CITATION_SHAPES,
  OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
  RFC7111_CSV_CONFORMS_TO,
  RFC8118_PDF_CONFORMS_TO,
  RFC_7111_BORROWED_NOTE,
  toWebAnnotationTarget,
  W3C_MEDIA_FRAGS_CONFORMS_TO,
} from "../platform/core/src/anchors.ts";
import { isPassageAnchor, PASSAGE_ANCHOR_KINDS } from "../platform/core/src/knowledge.ts";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const MAX_LEGACY_CITATION_SHAPES = 10;

export const BASELINE_LEGACY_CITATION_SHAPE_NAMES = new Set([
  "PendingChangeProvenance",
  "PlaceMemoryProvenance",
  "OutsideConnectionCitation",
  "ResearchCitation",
  "CallSourceCitation",
  "NotebookCitation",
  "PdfCitation",
  "PassageEvidence",
  "AttentionEvidence",
  "IncidentEvidenceItem",
]);

/**
 * All 19 canonical `PassageAnchor` kinds across Waves 1, 2, and 3 are now fully verified
 * (producer + client navigation + click-landing test + W3C Web Annotation mapping):
 *   - Wave 1: `mailPart` (BP87) and `transcriptSegment`, `calendarEvent`, `task` (BP88)
 *   - Wave 2: `decision` (BP89)
 *   - Wave 3: `outsideRecord` (BP78)
 * No kind may remain `"declared, producer pending"` — every kind in `PASSAGE_ANCHOR_KINDS` MUST ship all 3 pieces.
 */
export const ALLOWED_PENDING_ROLLOUT_KINDS = new Set([]);

const SAMPLE_QUOTE = {
  exact: "85% is fine, this order only, with a full year paid in advance",
  prefix: "Manager reviewed quote: ",
  suffix: " — approved for Q4.",
};

/**
 * Verified E.9 three-piece registry covering all 19 canonical `PassageAnchor` kinds:
 *   1. `producer`: module `PassageSource` file + verified symbol(s) emitting `kind: "<kind>"`;
 *   2. `navigation` + `navigationTest`: client navigation file + test verifying click lands on it;
 *   3. `sampleAnchor`: live input passed to `toWebAnnotationTarget(...)` to verify E.10 output.
 */
export const ANCHOR_REGISTRY = {
  file: {
    producer: { file: "modules/drive/server/knowledge.ts", symbols: ["drivePassages", 'kind: "file"'] },
    navigation: { file: "modules/office/client/knowledge-navigation.ts", symbols: ["watchPassage", 'anchor.kind === "file"'] },
    navigationTest: { file: "tests/knowledge-opensearch.spec.ts", symbols: ["citation.click()", "#/file/"] },
    sampleAnchor: { kind: "file" },
  },
  paragraph: {
    producer: { file: "modules/office/server/knowledge.ts", symbols: ["officePassages", 'kind: "paragraph"'] },
    navigation: { file: "modules/office/client/doc.ts", symbols: ["focusPassage", 'anchor.kind !== "paragraph"'] },
    navigationTest: { file: "tests/verification/office/knowledge-passages.mts", symbols: ['docHit.anchor.kind, "paragraph"', "citation.click()"] },
    sampleAnchor: { kind: "paragraph", start: 42, segmentId: "body", quote: SAMPLE_QUOTE },
  },
  cell: {
    producer: { file: "modules/office/server/knowledge-sheet.ts", symbols: ["indexCell", 'kind: "cell"'] },
    navigation: { file: "modules/office/client/sheet.ts", symbols: ["focusPassage", 'anchor.kind !== "cell"'] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "cell"', "quote"] },
    sampleAnchor: { kind: "cell", sheetId: "sheet-1", row: 2, column: 1, quote: { exact: "85%" } },
  },
  range: {
    producer: { file: "modules/office/server/knowledge-sheet.ts", symbols: ["indexWorkbook", 'kind: "range"'] },
    navigation: { file: "modules/office/client/sheet.ts", symbols: ["focusPassage", 'anchor.kind !== "range"'] },
    navigationTest: { file: "tests/verification/office/knowledge-passages.mts", symbols: ['sheetHit.anchor.kind, "range"', 'selected.range, "G24:G25"'] },
    sampleAnchor: { kind: "range", sheetId: "sheet-1", startRow: 0, endRow: 2, startColumn: 0, endColumn: 3 },
  },
  chart: {
    producer: { file: "modules/office/server/knowledge-sheet.ts", symbols: ["indexWorkbook", 'kind: "chart"'] },
    navigation: { file: "modules/office/client/sheet.ts", symbols: ["focusPassage", 'anchor.kind === "chart"'] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "chart"'] },
    sampleAnchor: { kind: "chart", sheetId: "sheet-1", chartId: "chart-1" },
  },
  comment: {
    producer: { file: "modules/office/server/knowledge-canonical.ts", symbols: ["officeCanonicalPassages", 'kind: "comment"'] },
    navigation: { file: "modules/office/client/knowledge-navigation.ts", symbols: ['anchor.kind === "comment"', "openComment"] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "comment"', "This passage moved."] },
    sampleAnchor: { kind: "comment", subUnitId: "sheet-1", threadId: "th-1", commentId: "cm-1", quote: SAMPLE_QUOTE },
  },
  baseRecord: {
    producer: { file: "modules/office/server/knowledge.ts", symbols: ["indexBase", 'kind: "baseRecord"'] },
    navigation: { file: "modules/office/client/base.ts", symbols: ["focusPassage", 'anchor.kind !== "baseRecord"'] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "baseRecord"'] },
    sampleAnchor: { kind: "baseRecord", tableId: "tbl-1", recordId: "rec-1" },
  },
  boardElement: {
    producer: { file: "modules/office/server/knowledge.ts", symbols: ["officePassages", 'kind: "boardElement"'] },
    navigation: { file: "modules/office/client/board.ts", symbols: ["focusPassage", 'anchor.kind !== "boardElement"'] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "boardElement"'] },
    sampleAnchor: { kind: "boardElement", pageId: "page-1", elementId: "el-1" },
  },
  page: {
    producer: { file: "modules/office/server/knowledge-pdf.ts", symbols: ["indexPdf", 'kind: "page"'] },
    navigation: { file: "modules/office/client/pdf.ts", symbols: ["focusPassage", 'anchor.kind !== "page"'] },
    navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ['anchor.kind === "page"'] },
    sampleAnchor: { kind: "page", page: 2 },
  },
  source: {
    producer: { file: "platform/server-core/src/knowledge-query.ts", symbols: ["productPassages", 'kind: "source"'] },
    navigation: { file: "platform/client-core/src/knowledge.tsx", symbols: ["passageHref", 'anchor.kind === "source"'] },
    navigationTest: { file: "tests/search-notebook.spec.ts", symbols: ["KNO-BP-AT-01", "docLink.click()"] },
    sampleAnchor: { kind: "source", href: "#/sites/policy-1" },
  },
  slide: {
    producer: { file: "modules/office/server/knowledge.ts", symbols: ["officePassages", 'kind: "slide"'] },
    navigation: { file: "modules/office/client/slide.ts", symbols: ["focusPassage", 'anchor.kind !== "slide"'] },
    navigationTest: { file: "tests/verification/office/knowledge-passages.mts", symbols: ['slideHit.anchor.kind, "slide"', "citation.click()"] },
    sampleAnchor: { kind: "slide", slideId: "slide-1", elementId: "box-1" },
  },
  message: {
    producer: { file: "modules/chat/server/knowledge.ts", symbols: ["chatPassages", 'kind: "message"'] },
    navigation: { file: "platform/client-core/src/knowledge.tsx", symbols: ["passageHref", 'anchor.kind === "message"', "conversationRoute"] },
    navigationTest: { file: "tests/knowledge-chat-topics.spec.ts", symbols: ["Open cited message", "data-message="] },
    sampleAnchor: { kind: "message", conversation: "conv-1", thread: "msg-root", quote: SAMPLE_QUOTE },
  },
  minutes: {
    producer: { file: "modules/minutes/server/knowledge.ts", symbols: ["minutesPassages", 'kind: "minutes"'] },
    navigation: { file: "platform/client-core/src/knowledge.tsx", symbols: ["passageHref", 'anchor.kind === "minutes"'] },
    navigationTest: { file: "tests/knowledge-meeting-facts.spec.ts", symbols: ["Open cited minutes", "#/meet/minutes/"] },
    sampleAnchor: {
      kind: "minutes",
      item: 2,
      revision: 1,
      segmentId: "seg-1",
      startMs: 6_000,
      endMs: 12_500,
      href: "#/meet/minutes/sum-1/2/1",
      quote: SAMPLE_QUOTE,
    },
  },
  // Wave 1 kinds verified by BP87 (`mailPart`) and BP88 (`transcriptSegment`, `calendarEvent`, `task`).
  mailPart: {
    producer: { file: "modules/mail/server/knowledge.ts", symbols: ["mailKnowledge", 'kind: "mailPart"'] },
    navigation: { file: "modules/mail/client/knowledge-navigation.ts", symbols: ["openMailPartAnchor", 'kind: "mailPart"'] },
    navigationTest: { file: "tests/mail-part-anchor.spec.ts", symbols: ["mailPartAnchorHref", "DEC-AT-105"] },
    sampleAnchor: { kind: "mailPart", mailboxId: "mbx-1", messageId: "msg-1", mimePart: "1.1", startOffset: 10, quote: SAMPLE_QUOTE },
  },
  transcriptSegment: {
    producer: { file: "modules/transcription/server/knowledge.ts", symbols: ["transcriptKnowledge", 'kind: "transcriptSegment"'] },
    navigation: { file: "modules/meet/client/knowledge-navigation.ts", symbols: ["transcriptSegmentHref", "loadTranscriptSegmentAnchor"] },
    navigationTest: { file: "tests/anchors-bp88.spec.ts", symbols: ["transcriptSegmentHref", "clickCitationLink"] },
    sampleAnchor: {
      kind: "transcriptSegment",
      callId: "call-1",
      transcriptRevision: "rev-1",
      segmentId: "seg-4",
      startMs: 15_000,
      endMs: 22_500,
      quote: SAMPLE_QUOTE,
    },
  },
  calendarEvent: {
    producer: { file: "modules/calendar/server/knowledge.ts", symbols: ["calendarKnowledge", 'kind: "calendarEvent"'] },
    navigation: { file: "modules/calendar/client/knowledge-navigation.ts", symbols: ["calendarEventHref", "parseCalendarEventRoute"] },
    navigationTest: { file: "tests/anchors-bp88.spec.ts", symbols: ["calendarEventHref", "clickCitationLink"] },
    sampleAnchor: { kind: "calendarEvent", calendarId: "cal-1", eventId: "evt-1", occurrence: "2026-12-10T09:00:00Z" },
  },
  task: {
    producer: { file: "modules/todos/server/knowledge.ts", symbols: ["todoKnowledge", 'kind: "task"'] },
    navigation: { file: "modules/calendar/client/knowledge-navigation.ts", symbols: ["taskAnchorHref", "parseTaskAnchorRoute"] },
    navigationTest: { file: "tests/anchors-bp88.spec.ts", symbols: ["taskAnchorHref", "clickCitationLink"] },
    sampleAnchor: { kind: "task", listId: "list-1", taskId: "task-1" },
  },
  // Wave 3 final kind verified by BP78 (`outsideRecord`).
  outsideRecord: {
    producer: { file: "modules/automation/server/knowledge-outside-record-anchor.ts", symbols: ["createOutsideRecordPassageSource", 'kind: "outsideRecord"'] },
    navigation: { file: "modules/automation/client/knowledge-navigation.ts", symbols: ["outsideRecordAnchorHref", "parseOutsideRecordAnchorRoute"] },
    navigationTest: { file: "tests/trace-refs-drivers-bp78.spec.ts", symbols: ["outsideRecordAnchorHref", "data-anchor-focused"] },
    sampleAnchor: { kind: "outsideRecord", connectionId: "conn-crm", recordId: "opp-1", field: "discount_pct" },
  },
  // Wave 2 kind verified by BP89 (`decision`).
  decision: {
    producer: { file: "modules/decisions/server/knowledge-decision-anchor.ts", symbols: ["createDecisionPassageSource", 'kind: "decision"'] },
    navigation: { file: "modules/decisions/client/knowledge-navigation.ts", symbols: ["decisionAnchorHref", "parseDecisionAnchorRoute"] },
    navigationTest: { file: "tests/decisions-evidence-bp89.spec.ts", symbols: ["decisionAnchorHref", "data-anchor-focused"] },
    sampleAnchor: { kind: "decision", decisionId: "dec-1", optionId: "opt-2", version: 2 },
  },
};

function verifyFilePiece(root, kind, label, piece, problems) {
  if (!piece || typeof piece.file !== "string" || !piece.file) {
    problems.push(`Anchor kind "${kind}" is missing ${label}.`);
    return;
  }
  const abs = join(root, piece.file);
  if (!existsSync(abs)) {
    problems.push(`Anchor kind "${kind}" has missing ${label} file: ${piece.file}`);
    return;
  }
  const content = readFileSync(abs, "utf8");
  for (const symbol of piece.symbols ?? []) {
    if (!content.includes(symbol)) {
      problems.push(`Anchor kind "${kind}" ${label} (${piece.file}) is missing expected token ${JSON.stringify(symbol)}.`);
    }
  }
}

function selectorsOf(target) {
  if (!target || typeof target !== "object" || target.selector === undefined) return [];
  return Array.isArray(target.selector) ? target.selector : [target.selector];
}

function verifyWebAnnotationMapping(kind, sampleAnchor, mapToWebAnnotation, problems) {
  if (!sampleAnchor || sampleAnchor.kind !== kind) {
    problems.push(`Anchor kind "${kind}" is missing a valid Web Annotation mapping sampleAnchor.`);
    return;
  }
  if (!isPassageAnchor(sampleAnchor) && PASSAGE_ANCHOR_KINDS.includes(kind)) {
    problems.push(`Anchor kind "${kind}" sampleAnchor failed isPassageAnchor runtime validation.`);
    return;
  }
  const resourceUri = `https://workspace.example/resources/${kind}-sample`;
  let unpinned;
  let pinned;
  try {
    unpinned = mapToWebAnnotation(resourceUri, sampleAnchor);
    pinned = mapToWebAnnotation(resourceUri, sampleAnchor, "rev-check");
  } catch (error) {
    problems.push(`Anchor kind "${kind}" Web Annotation mapping threw: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (unpinned === undefined || unpinned === null || pinned === undefined || pinned === null) {
    problems.push(`Anchor kind "${kind}" is missing a Web Annotation mapping (returned empty target).`);
    return;
  }

  if (kind === "file" || kind === "source") {
    if (unpinned !== resourceUri) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must return the bare resource IRI when unpinned.`);
    }
    if (typeof pinned !== "object" || pinned.type !== "SpecificResource" || pinned.source !== resourceUri || pinned.selector !== undefined) {
      problems.push(`Anchor kind "${kind}" pinned Web Annotation mapping must be a SpecificResource with TimeState and no selector.`);
    }
    return;
  }

  if (typeof unpinned !== "object" || unpinned.type !== "SpecificResource" || typeof unpinned.source !== "string" || !unpinned.source) {
    problems.push(`Anchor kind "${kind}" Web Annotation mapping must return a SpecificResource with a non-empty source.`);
    return;
  }
  if (typeof pinned !== "object" || pinned.type !== "SpecificResource" || pinned.revision !== "rev-check" || pinned.state?.type !== "TimeState") {
    problems.push(`Anchor kind "${kind}" pinned Web Annotation mapping must populate revision and TimeState.`);
    return;
  }

  const selectors = selectorsOf(unpinned);
  if (selectors.length === 0) {
    problems.push(`Anchor kind "${kind}" Web Annotation mapping produced no selector.`);
    return;
  }

  if (kind === "cell" || kind === "range") {
    if (!unpinned.source.includes("#sheet=")) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must disambiguate sheets via #sheet= on source.`);
    }
    const frag = selectors.find((s) => s.type === "FragmentSelector");
    if (!frag || frag.conformsTo !== RFC7111_CSV_CONFORMS_TO || frag.note !== RFC_7111_BORROWED_NOTE) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must emit an RFC 7111 FragmentSelector carrying RFC_7111_BORROWED_NOTE.`);
    }
  } else if (kind === "page") {
    const frag = selectors.find((s) => s.type === "FragmentSelector");
    if (!frag || frag.conformsTo !== RFC8118_PDF_CONFORMS_TO || !/^page=\d+$/.test(frag.value)) {
      problems.push(`Anchor kind "page" Web Annotation mapping must emit an RFC 8118 page=<n> FragmentSelector.`);
    }
  } else if (kind === "minutes" || kind === "transcriptSegment") {
    const frag = selectors.find((s) => s.type === "FragmentSelector");
    if (!frag || frag.conformsTo !== W3C_MEDIA_FRAGS_CONFORMS_TO || !/^t=\d+(?:\.\d+)?,\d+(?:\.\d+)?$/.test(frag.value)) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must emit a W3C Media Fragments t=start,end FragmentSelector.`);
    }
  } else if (kind === "paragraph" || kind === "mailPart") {
    const pos = selectors.find((s) => s.type === "TextPositionSelector");
    if (!pos || typeof pos.start !== "number" || typeof pos.end !== "number" || pos.end < pos.start) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must emit a valid TextPositionSelector.`);
    }
  } else {
    const frag = selectors.find((s) => s.type === "FragmentSelector");
    if (!frag || frag.conformsTo !== OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must emit a structured FragmentSelector.`);
    }
  }

  if ("quote" in sampleAnchor && sampleAnchor.quote) {
    const quoteSel = selectors.find((s) => s.type === "TextQuoteSelector");
    if (!quoteSel || quoteSel.exact !== sampleAnchor.quote.exact) {
      problems.push(`Anchor kind "${kind}" Web Annotation mapping must emit a TextQuoteSelector when quote is present.`);
    }
  }
}

/**
 * Strips `//` and `/* ... *\/` comments while keeping string/template literals intact and
 * preserving line structure, so comments can neither corrupt brace scanning nor spoof E.12 matches.
 */
function stripComments(source) {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu,
    (match) => (match[0] === "/" ? (match[1] === "*" ? match.replace(/[^\n]/gu, " ") : "") : match),
  );
}

function extractDeclarationBody(source, matchIndex, keyword) {
  const after = source.slice(matchIndex);
  if (keyword === "interface") {
    const open = after.indexOf("{");
    if (open === -1) return after.slice(0, 200);
    let depth = 0;
    for (let i = open; i < after.length; i++) {
      if (after[i] === "{") depth++;
      else if (after[i] === "}") {
        depth--;
        if (depth === 0) return after.slice(0, i + 1);
      }
    }
    return after;
  }

  // `export type` alias: balance `{}` / `()` / `[]` so multi-line object types and ASI-terminated aliases
  // are extracted accurately without stopping at inner semicolons or bleeding into the next declaration.
  const eq = after.indexOf("=");
  if (eq === -1) return after.slice(0, 200);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = "";
  let escaped = false;
  for (let i = eq + 1; i < after.length; i++) {
    const ch = after[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === ";") return after.slice(0, i + 1);
      if (ch === "\n") {
        const beforeTrim = after.slice(eq + 1, i).trimEnd();
        const rest = after.slice(i + 1);
        const nextLine = rest.trimStart();
        const continues = beforeTrim.length === 0
          || /[=|&?,:(]\s*$/u.test(beforeTrim)
          || /^[|&?]/u.test(nextLine);
        if (!continues) return after.slice(0, i);
      }
    }
  }
  return after;
}

function verifyLegacyCitationShapes(root, coreSrcDir, legacyShapes, problems) {
  if (legacyShapes.length > MAX_LEGACY_CITATION_SHAPES) {
    problems.push(
      `E.12 violation: LEGACY_CITATION_SHAPES has ${legacyShapes.length} entries (max ${MAX_LEGACY_CITATION_SHAPES}); the unmigrated citation shapes inventory may only shrink, never grow.`,
    );
  }

  const seenNames = new Set();
  const allowedByFile = new Map();
  for (const entry of legacyShapes) {
    if (seenNames.has(entry.name)) {
      problems.push(`E.12 violation: duplicate legacy citation shape "${entry.name}".`);
      continue;
    }
    seenNames.add(entry.name);
    if (!BASELINE_LEGACY_CITATION_SHAPE_NAMES.has(entry.name)) {
      problems.push(
        `E.12 violation: "${entry.name}" in LEGACY_CITATION_SHAPES is not one of the 10 pre-BP85 legacy shapes; new citation/provenance shapes must wrap PassageAnchor/EvidenceProvenance.`,
      );
    }
    const abs = join(root, entry.path);
    if (!existsSync(abs)) {
      problems.push(`E.12 violation: legacy citation shape "${entry.name}" references missing file ${entry.path}.`);
      continue;
    }
    const content = readFileSync(abs, "utf8");
    const declRe = new RegExp(`export\\s+(?:interface|type)\\s+${entry.name}\\b`);
    if (!declRe.test(content)) {
      problems.push(`E.12 violation: legacy citation shape "${entry.name}" is not exported by ${entry.path} (remove it from LEGACY_CITATION_SHAPES once migrated).`);
    }
    const normalizedPath = entry.path.replaceAll("\\", "/");
    const set = allowedByFile.get(normalizedPath) ?? new Set();
    set.add(entry.name);
    allowedByFile.set(normalizedPath, set);
  }

  if (!existsSync(coreSrcDir)) {
    problems.push(`E.12 violation: core source directory not found: ${coreSrcDir}`);
    return;
  }

  const declPattern = /export\s+(?:declare\s+)?(interface|type)\s+([A-Za-z0-9_]*(?:Citation|Provenance|Evidence|EvidenceItem))\b/g;
  const unifiedRefPattern = /\b(PassageAnchor|PinnedAnchor|EvidenceItem|EvidenceProvenance)\b/;

  for (const name of readdirSync(coreSrcDir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    if (name === "decisions.ts" || name === "anchors.ts") continue;
    const abs = join(coreSrcDir, name);
    if (!statSync(abs).isFile()) continue;
    const relPath = posix.join("platform/core/src", name);
    const stripped = stripComments(readFileSync(abs, "utf8"));
    const allowedInFile = allowedByFile.get(relPath);
    for (const match of stripped.matchAll(declPattern)) {
      const [, keyword, typeName] = match;
      if (allowedInFile?.has(typeName)) continue;
      const body = extractDeclarationBody(stripped, match.index ?? 0, keyword);
      if (!unifiedRefPattern.test(body)) {
        problems.push(
          `E.12 violation: new citation/provenance/evidence shape "${typeName}" in ${relPath} does not wrap PassageAnchor, PinnedAnchor, EvidenceProvenance, or EvidenceItem.`,
        );
      }
    }
  }
}

export function verifyAnchors({
  root = defaultRoot,
  kinds = PASSAGE_ANCHOR_KINDS,
  registry = ANCHOR_REGISTRY,
  mapToWebAnnotation = toWebAnnotationTarget,
  legacyShapes = LEGACY_CITATION_SHAPES,
  coreSrcDir = join(root, "platform/core/src"),
} = {}) {
  const problems = [];
  const verifiedKinds = [];
  const pendingKinds = [];

  for (const kind of kinds) {
    const entry = registry[kind];
    if (!entry) {
      problems.push(
        `Anchor kind "${kind}" is missing from ANCHOR_REGISTRY (missing producer, navigation, navigation test, and Web Annotation mapping).`,
      );
      continue;
    }

    // Piece 3: live W3C Web Annotation mapping is required for EVERY kind (including pending Wave 1/2 rollout kinds).
    verifyWebAnnotationMapping(kind, entry.sampleAnchor, mapToWebAnnotation, problems);

    if (entry.status === "declared, producer pending") {
      if (!ALLOWED_PENDING_ROLLOUT_KINDS.has(kind)) {
        problems.push(
          `Anchor kind "${kind}" may not use "declared, producer pending" (missing producer, navigation, and navigation test).`,
        );
      } else {
        pendingKinds.push({ kind, workPackage: entry.workPackage ?? "planned", status: entry.status });
      }
      continue;
    }

    // Piece 1: PassageSource producer on disk.
    verifyFilePiece(root, kind, "producer", entry.producer, problems);
    // Piece 2: client navigation + click-landing navigation test on disk.
    verifyFilePiece(root, kind, "navigation", entry.navigation, problems);
    verifyFilePiece(root, kind, "navigation test", entry.navigationTest, problems);
    verifiedKinds.push(kind);
  }

  for (const key of Object.keys(registry)) {
    if (!kinds.includes(key)) {
      problems.push(`ANCHOR_REGISTRY contains unknown kind "${key}" not present in PASSAGE_ANCHOR_KINDS.`);
    }
  }

  verifyLegacyCitationShapes(root, coreSrcDir, legacyShapes, problems);

  return {
    ok: problems.length === 0,
    problems,
    verifiedKinds,
    pendingKinds,
    legacyCount: legacyShapes.length,
  };
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const root = resolve(process.argv[2] ?? defaultRoot);
  const report = verifyAnchors({ root });
  if (!report.ok) {
    console.error(`${report.problems.length} anchor check problem${report.problems.length === 1 ? "" : "s"}:\n  ${report.problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(
    `Anchors hold: ${report.verifiedKinds.length} verified kinds (producer + navigation + test + Web Annotation), ${report.pendingKinds.length} declared/producer pending, ${report.legacyCount}/${MAX_LEGACY_CITATION_SHAPES} legacy citation shapes.`,
  );
  for (const item of report.pendingKinds) {
    console.log(`  - ${item.kind} (${item.workPackage}): ${item.status} [Web Annotation mapping verified]`);
  }
}
