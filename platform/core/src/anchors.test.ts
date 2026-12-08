import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import {
  ANCHOR_RESOLUTION_STATUSES,
  ANCHOR_UNAVAILABLE_REASONS,
  anchorResolutionResultSchema,
  isPinnedAnchor,
  LEGACY_CITATION_SHAPES,
  pinnedAnchorSchema,
  resolvePinnedAnchor,
  RFC7111_CSV_CONFORMS_TO,
  RFC8118_PDF_CONFORMS_TO,
  toWebAnnotationTarget,
  W3C_MEDIA_FRAGS_CONFORMS_TO,
  webAnnotationTargetSchema,
  type PinnedAnchor,
  type WebAnnotationSpecificResource,
} from "./anchors.ts";
import {
  isPassageAnchor,
  isPassageAnchorQuote,
  isTextBearingAnchorKind,
  normalizeAnchorQuote,
  PASSAGE_ANCHOR_KINDS,
  passageAnchorQuoteSchema,
  passageAnchorSchema,
  QUOTE_CONTEXT_MAX_CHARS,
  TEXT_BEARING_ANCHOR_KINDS,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "./knowledge.ts";
import type { ResourceRef } from "./resource.ts";

const ajv = new Ajv();
const validateAnchor = ajv.compile(passageAnchorSchema);
const validateQuote = ajv.compile(passageAnchorQuoteSchema);
const validatePinned = ajv.compile(pinnedAnchorSchema);
const validateTarget = ajv.compile(webAnnotationTargetSchema);
const validateResolution = ajv.compile(anchorResolutionResultSchema);

const sampleResource: ResourceRef = { workspace: "acme", type: "drive.file", id: "file-42" };
const sampleQuote: PassageAnchorQuote = {
  exact: "approve 18% renewal discount",
  prefix: "Sales recommends that we ",
  suffix: " before quarter end.",
};

const ALL_19_ANCHORS: readonly PassageAnchor[] = [
  { kind: "file" },
  { kind: "paragraph", start: 42, segmentId: "body", quote: sampleQuote },
  { kind: "cell", sheetId: "sheet-1", row: 4, column: 2, quote: { exact: "18%" } },
  { kind: "range", sheetId: "sheet-1", startRow: 1, endRow: 5, startColumn: 0, endColumn: 3 },
  { kind: "chart", sheetId: "sheet-1", chartId: "chart-rev" },
  { kind: "comment", subUnitId: "doc", threadId: "th-1", commentId: "cm-2", quote: sampleQuote },
  { kind: "baseRecord", tableId: "tbl-plan", recordId: "rec-beta" },
  { kind: "boardElement", pageId: "p1", elementId: "sticky-9" },
  { kind: "page", page: 3 },
  { kind: "source", href: "#/sites/policy-1" },
  { kind: "slide", slideId: "slide-2", elementId: "shape-4" },
  { kind: "message", conversation: "conv-1", thread: "msg-root", quote: sampleQuote },
  {
    kind: "minutes",
    item: 2,
    revision: 1,
    segmentId: "seg-8",
    startMs: 12_500,
    endMs: 24_000,
    href: "#/meet/minutes/call-9/item-2",
    quote: sampleQuote,
  },
  {
    kind: "mailPart",
    mailboxId: "mbx-1",
    messageId: "mail-7",
    mimePart: "1.1",
    startOffset: 120,
    quote: sampleQuote,
  },
  {
    kind: "transcriptSegment",
    callId: "call-9",
    transcriptRevision: "tr-rev-2",
    segmentId: "seg-14",
    startMs: 45_000,
    endMs: 58_250,
    quote: sampleQuote,
  },
  { kind: "calendarEvent", calendarId: "cal-team", eventId: "evt-q1", occurrence: "2026-12-15T10:00:00Z" },
  { kind: "task", listId: "list-exec", taskId: "task-99" },
  { kind: "outsideRecord", connectionId: "conn-crm", recordId: "opp-1001", field: "discount_pct" },
  { kind: "decision", decisionId: "dec-55", optionId: "opt-b", version: 2 },
];

test("PassageAnchor defines all 19 kinds and 7 text-bearing kinds matching both JSON Schema and runtime validator (E.8)", () => {
  assert.equal(PASSAGE_ANCHOR_KINDS.length, 19);
  assert.equal(TEXT_BEARING_ANCHOR_KINDS.length, 7);
  assert.deepEqual(
    [...ALL_19_ANCHORS.map((a) => a.kind)].sort(),
    [...PASSAGE_ANCHOR_KINDS].sort(),
  );

  for (const anchor of ALL_19_ANCHORS) {
    assert.equal(validateAnchor(anchor), true, `JSON Schema rejected ${anchor.kind}`);
    assert.equal(isPassageAnchor(anchor), true, `isPassageAnchor rejected ${anchor.kind}`);
    const pinned: PinnedAnchor = { resource: sampleResource, anchor, revision: "rev-7" };
    assert.equal(validatePinned(pinned), true, `pinnedAnchorSchema rejected ${anchor.kind}`);
    assert.equal(isPinnedAnchor(pinned), true, `isPinnedAnchor rejected ${anchor.kind}`);
  }

  // Non-text-bearing kinds must reject `quote` in both schema and runtime guard.
  for (const anchor of ALL_19_ANCHORS) {
    if (isTextBearingAnchorKind(anchor.kind)) continue;
    const withQuote = { ...anchor, quote: sampleQuote };
    assert.equal(validateAnchor(withQuote), false, `schema unexpectedly accepted quote on ${anchor.kind}`);
    assert.equal(isPassageAnchor(withQuote), false, `isPassageAnchor unexpectedly accepted quote on ${anchor.kind}`);
  }

  // Invalid new anchor kinds fail both validators.
  const invalids: unknown[] = [
    { kind: "mailPart", mailboxId: "mbx", messageId: "m1", mimePart: "1", startOffset: -1 },
    { kind: "transcriptSegment", callId: "c1", transcriptRevision: "r1", segmentId: "s1", startMs: 0 },
    { kind: "calendarEvent", calendarId: "", eventId: "e1" },
    { kind: "task", listId: "l1" },
    { kind: "outsideRecord", connectionId: "conn", recordId: "rec", extra: true },
    { kind: "decision", decisionId: "d1", version: 0 },
    { kind: "unknownKind" },
  ];
  for (const bad of invalids) {
    assert.equal(validateAnchor(bad), false);
    assert.equal(isPassageAnchor(bad), false);
  }
});

test("PassageAnchorQuote enforces 32-char prefix/suffix boundary and safe normalization (E.8)", () => {
  assert.equal(QUOTE_CONTEXT_MAX_CHARS, 32);

  const exactly32 = "a".repeat(32);
  const tooLong33 = "b".repeat(33);

  assert.equal(validateQuote({ exact: "quoted text", prefix: exactly32, suffix: exactly32 }), true);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: exactly32, suffix: exactly32 }), true);

  assert.equal(validateQuote({ exact: "quoted text", prefix: tooLong33 }), false);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: tooLong33 }), false);
  assert.equal(validateQuote({ exact: "quoted text", suffix: tooLong33 }), false);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", suffix: tooLong33 }), false);

  // Prefix keeps the trailing 32 characters immediately before `exact`; suffix keeps the leading 32 characters immediately after.
  const longPrefix = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"; // 40 chars
  const longSuffix = "abcdefghijklmnopqrstuvwxyz0123456789ABCD"; // 40 chars
  const normalized = normalizeAnchorQuote({ exact: "supplier B", prefix: longPrefix, suffix: longSuffix });
  assert.ok(normalized);
  assert.equal(normalized.exact, "supplier B");
  assert.equal(normalized.prefix, longPrefix.slice(-32));
  assert.equal(normalized.suffix, longSuffix.slice(0, 32));
  assert.equal(normalized.prefix!.length, 32);
  assert.equal(normalized.suffix!.length, 32);
  assert.equal(validateQuote(normalized), true);

  // Surrogate pair sitting across the 32-unit boundary is never split into an unpaired surrogate.
  const emojiPrefix = `prefix_${"x".repeat(6)}😀${"y".repeat(31)}`;
  const emojiSuffix = `${"z".repeat(31)}😀trailing`;
  const emojiNormalized = normalizeAnchorQuote({ exact: "core", prefix: emojiPrefix, suffix: emojiSuffix });
  assert.ok(emojiNormalized?.prefix && emojiNormalized?.suffix);
  assert.ok(emojiNormalized.prefix.length <= 32);
  assert.ok(emojiNormalized.suffix.length <= 32);
  // encodeURIComponent throws URIError on any lone UTF-16 surrogate.
  assert.doesNotThrow(() => encodeURIComponent(emojiNormalized.prefix!));
  assert.doesNotThrow(() => encodeURIComponent(emojiNormalized.suffix!));

  // Empty/blank exact returns undefined; empty prefix/suffix are omitted.
  assert.equal(normalizeAnchorQuote(undefined), undefined);
  assert.equal(normalizeAnchorQuote({ exact: "" }), undefined);
  assert.equal(normalizeAnchorQuote({ exact: "   " }), undefined);
  assert.deepEqual(normalizeAnchorQuote({ exact: "ok", prefix: "", suffix: "" }), { exact: "ok" });
});

test("toWebAnnotationTarget maps all 19 PassageAnchor kinds to valid W3C Web Annotation targets (E.10)", () => {
  for (const anchor of ALL_19_ANCHORS) {
    const target = toWebAnnotationTarget("https://workspace.example/resources/file-42", anchor, "rev-9");
    assert.equal(validateTarget(target), true, `invalid WebAnnotationTarget for ${anchor.kind}`);
    assert.equal(typeof target, "object");
    const specific = target as WebAnnotationSpecificResource;
    assert.equal(specific.type, "SpecificResource");
    assert.equal(specific.revision, "rev-9");
    assert.deepEqual(specific.state, { type: "TimeState", revision: "rev-9" });
  }

  // RFC 8118 for PDF pages.
  const pdfTarget = toWebAnnotationTarget("urn:ow:file:pdf-1", { kind: "page", page: 7 }) as WebAnnotationSpecificResource;
  assert.deepEqual(pdfTarget.selector, {
    type: "FragmentSelector",
    value: "page=7",
    conformsTo: RFC8118_PDF_CONFORMS_TO,
  });

  // W3C Media Fragments for transcriptSegment & minutes.
  const trTarget = toWebAnnotationTarget("urn:ow:call:call-9", {
    kind: "transcriptSegment",
    callId: "call-9",
    transcriptRevision: "rev-2",
    segmentId: "seg-1",
    startMs: 12_500,
    endMs: 24_000,
    quote: { exact: "we agree on option B" },
  }) as WebAnnotationSpecificResource;
  assert.ok(Array.isArray(trTarget.selector));
  assert.deepEqual(trTarget.selector[0], {
    type: "FragmentSelector",
    value: "t=12.5,24",
    conformsTo: W3C_MEDIA_FRAGS_CONFORMS_TO,
  });
  assert.deepEqual(trTarget.selector[1], {
    type: "TextQuoteSelector",
    exact: "we agree on option B",
  });

  // RFC 7111 borrowed syntax note for spreadsheets (1-based coordinates).
  const cellTarget = toWebAnnotationTarget("urn:ow:sheet:s1", {
    kind: "cell",
    sheetId: "Q1-Plan",
    row: 0,
    column: 2,
  }) as WebAnnotationSpecificResource;
  assert.ok(cellTarget.selector && !Array.isArray(cellTarget.selector));
  assert.equal(cellTarget.selector.type, "FragmentSelector");
  assert.equal(cellTarget.selector.value, "cell=1,3");
  assert.equal(cellTarget.selector.conformsTo, RFC7111_CSV_CONFORMS_TO);
  assert.match(cellTarget.selector.note ?? "", /RFC 7111.*Q1-Plan/);

  // TextPositionSelector + TextQuoteSelector for paragraphs.
  const paraTarget = toWebAnnotationTarget("urn:ow:doc:d1", {
    kind: "paragraph",
    start: 100,
    quote: { exact: "net 30 days", prefix: "Payment terms are ", suffix: " upon receipt." },
  }) as WebAnnotationSpecificResource;
  assert.ok(Array.isArray(paraTarget.selector));
  assert.deepEqual(paraTarget.selector[0], { type: "TextPositionSelector", start: 100, end: 111 });
  assert.deepEqual(paraTarget.selector[1], {
    type: "TextQuoteSelector",
    exact: "net 30 days",
    prefix: "Payment terms are ",
    suffix: " upon receipt.",
  });
});

test("resolvePinnedAnchor resolves exact, moved (with context disambiguation), changed_readonly, and all unavailable reasons (E.8)", async () => {
  assert.deepEqual(ANCHOR_RESOLUTION_STATUSES, ["exact", "moved", "changed_readonly", "unavailable"]);
  assert.deepEqual(ANCHOR_UNAVAILABLE_REASONS, ["deleted", "unreadable", "version_not_retained", "not_found"]);

  const pinned: PinnedAnchor = {
    resource: sampleResource,
    revision: "rev-1",
    anchor: {
      kind: "paragraph",
      start: 10,
      quote: { exact: "Option B", prefix: "Finance prefers ", suffix: " for Q1." },
    },
  };

  // 1. Exact match on same revision.
  const exact = await resolvePinnedAnchor(pinned, {
    async inspect() {
      return { exists: true, readable: true, currentRevision: "rev-1", textAtPinned: "Option B" };
    },
  });
  assert.equal(exact.status, "exact");
  assert.equal(validateResolution(exact), true);

  // 2. Moved: disambiguates second occurrence using prefix/suffix context.
  const movedDoc = "Sales rejected Option B earlier. Later, Finance prefers Option B for Q1.";
  const expectedOffset = movedDoc.indexOf("Finance prefers Option B") + "Finance prefers ".length;
  const moved = await resolvePinnedAnchor(pinned, {
    async inspect() {
      return {
        exists: true,
        readable: true,
        currentRevision: "rev-2",
        textAtPinned: "different",
        currentText: movedDoc,
      };
    },
  });
  assert.equal(moved.status, "moved");
  assert.equal(moved.resolvedAnchor?.kind, "paragraph");
  if (moved.resolvedAnchor?.kind === "paragraph") {
    assert.equal(moved.resolvedAnchor.start, expectedOffset);
  }
  assert.equal(validateResolution(moved), true);

  // 3. Changed read-only fallback when pinned historical revision is retained.
  const readonly = await resolvePinnedAnchor(pinned, {
    async inspect() {
      return {
        exists: true,
        readable: true,
        currentRevision: "rev-3",
        currentText: "Completely rewritten paragraph.",
        pinnedRevisionRetained: true,
        pinnedRevisionText: "Option B",
      };
    },
  });
  assert.equal(readonly.status, "changed_readonly");
  assert.equal(readonly.resolvedRevision, "rev-1");
  assert.equal(readonly.matchedText, "Option B");
  assert.equal(validateResolution(readonly), true);

  // 4. Unavailable: version_not_retained, deleted, unreadable, not_found.
  const notRetained = await resolvePinnedAnchor(pinned, {
    async inspect() {
      return { exists: true, readable: true, currentRevision: "rev-4", currentText: "Rewritten.", pinnedRevisionRetained: false };
    },
  });
  assert.equal(notRetained.status, "unavailable");
  assert.equal(notRetained.unavailableReason, "version_not_retained");
  assert.equal(validateResolution(notRetained), true);

  const deleted = await resolvePinnedAnchor(pinned, {
    async inspect() { return { exists: false, readable: false }; },
  });
  assert.equal(deleted.status, "unavailable");
  assert.equal(deleted.unavailableReason, "deleted");

  const unreadable = await resolvePinnedAnchor(pinned, {
    async inspect() { return { exists: true, readable: false }; },
  });
  assert.equal(unreadable.status, "unavailable");
  assert.equal(unreadable.unavailableReason, "unreadable");

  const notFound = await resolvePinnedAnchor(
    { resource: sampleResource, anchor: { kind: "paragraph", start: 0, quote: { exact: "missing" } } },
    { async inspect() { return { exists: true, readable: true, structuralMatch: false, currentText: "other text" }; } },
  );
  assert.equal(notFound.status, "unavailable");
  assert.equal(notFound.unavailableReason, "not_found");
});

test("LEGACY_CITATION_SHAPES lists the exact 10 unmigrated shapes and every path resolves to its exported declaration (E.12)", () => {
  const expectedNames = [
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
  ];
  assert.equal(LEGACY_CITATION_SHAPES.length, 10);
  assert.deepEqual(LEGACY_CITATION_SHAPES.map((entry) => entry.name), expectedNames);

  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  for (const entry of LEGACY_CITATION_SHAPES) {
    const abs = resolve(repoRoot, entry.path);
    assert.equal(existsSync(abs), true, `missing file ${entry.path} for ${entry.name}`);
    const content = readFileSync(abs, "utf8");
    assert.match(content, new RegExp(`export\\s+(?:interface|type)\\s+${entry.name}\\b`), `${entry.name} not exported by ${entry.path}`);
  }
});
