import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import {
  ANCHOR_RESOLUTION_STATUSES,
  ANCHOR_UNAVAILABLE_REASONS,
  anchorQuoteOf,
  anchorResolutionResultSchema,
  findQuoteInText,
  isPinnedAnchor,
  LEGACY_CITATION_SHAPES,
  passageAnchorHref,
  pinnedAnchorSchema,
  resolvePinnedAnchor,
  RFC7111_CSV_CONFORMS_TO,
  RFC8118_PDF_CONFORMS_TO,
  RFC_7111_BORROWED_NOTE,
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

  // Invalid anchor payloads fail validators (including NaN/Infinity/float/relational bounds).
  const schemaInvalids: unknown[] = [
    { kind: "mailPart", mailboxId: "mbx", messageId: "m1", mimePart: "1", startOffset: -1 },
    { kind: "transcriptSegment", callId: "c1", transcriptRevision: "r1", segmentId: "s1", startMs: 0 },
    { kind: "calendarEvent", calendarId: "", eventId: "e1" },
    { kind: "calendarEvent", calendarId: "   ", eventId: "e1" },
    { kind: "task", listId: "l1" },
    { kind: "outsideRecord", connectionId: "conn", recordId: "rec", extra: true },
    { kind: "decision", decisionId: "d1", version: 0 },
    { kind: "decision", decisionId: "d1", version: 1.5 },
    { kind: "unknownKind" },
  ];
  for (const bad of schemaInvalids) {
    assert.equal(validateAnchor(bad), false);
    assert.equal(isPassageAnchor(bad), false);
  }

  // Relational and non-finite numeric invariants enforced by `isPassageAnchor`.
  const relationalInvalids: unknown[] = [
    { kind: "paragraph", start: Number.NaN },
    { kind: "paragraph", start: Number.POSITIVE_INFINITY },
    { kind: "range", sheetId: "s1", startRow: 5, endRow: 2, startColumn: 0, endColumn: 3 },
    { kind: "range", sheetId: "s1", startRow: 1, endRow: 2, startColumn: 4, endColumn: 1 },
    { kind: "minutes", item: 0, revision: 1, segmentId: "s", startMs: 5000, endMs: 4000, href: "#/meet/minutes/1" },
    { kind: "transcriptSegment", callId: "c1", transcriptRevision: "r1", segmentId: "s1", startMs: 9000, endMs: 8000 },
  ];
  for (const bad of relationalInvalids) {
    assert.equal(isPassageAnchor(bad), false);
  }
});

test("PassageAnchorQuote enforces 32 code-point prefix/suffix boundary and safe normalization (E.8)", () => {
  assert.equal(QUOTE_CONTEXT_MAX_CHARS, 32);

  const exactly32 = "a".repeat(32);
  const tooLong33 = "b".repeat(33);
  const exactly32Emoji = "😀".repeat(32); // 32 Unicode code points (64 UTF-16 units)
  const tooLong33Emoji = "😀".repeat(33);

  assert.equal(validateQuote({ exact: "quoted text", prefix: exactly32, suffix: exactly32 }), true);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: exactly32, suffix: exactly32 }), true);
  assert.equal(validateQuote({ exact: "quoted text", prefix: exactly32Emoji, suffix: exactly32Emoji }), true);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: exactly32Emoji, suffix: exactly32Emoji }), true);

  assert.equal(validateQuote({ exact: "quoted text", prefix: tooLong33 }), false);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: tooLong33 }), false);
  assert.equal(validateQuote({ exact: "quoted text", suffix: tooLong33 }), false);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", suffix: tooLong33 }), false);
  assert.equal(validateQuote({ exact: "quoted text", prefix: tooLong33Emoji }), false);
  assert.equal(isPassageAnchorQuote({ exact: "quoted text", prefix: tooLong33Emoji }), false);
  assert.equal(validateQuote({ exact: "   " }), false);
  assert.equal(isPassageAnchorQuote({ exact: "   " }), false);

  // Prefix keeps the trailing 32 code points immediately before `exact`; suffix keeps the leading 32 code points immediately after.
  const longPrefix = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"; // 40 chars
  const longSuffix = "abcdefghijklmnopqrstuvwxyz0123456789ABCD"; // 40 chars
  const normalized = normalizeAnchorQuote({ exact: "supplier B", prefix: longPrefix, suffix: longSuffix });
  assert.ok(normalized);
  assert.equal(normalized.exact, "supplier B");
  assert.equal(normalized.prefix, longPrefix.slice(-32));
  assert.equal(normalized.suffix, longSuffix.slice(0, 32));
  assert.equal([...normalized.prefix!].length, 32);
  assert.equal([...normalized.suffix!].length, 32);
  assert.equal(validateQuote(normalized), true);
  assert.equal(isPassageAnchorQuote(normalized), true);

  // Surrogate pair sitting across the 32 code-point boundary is never split into an unpaired surrogate.
  const emojiPrefix = `prefix_${"x".repeat(6)}😀${"y".repeat(31)}`;
  const emojiSuffix = `${"z".repeat(31)}😀trailing`;
  const emojiNormalized = normalizeAnchorQuote({ exact: "core", prefix: emojiPrefix, suffix: emojiSuffix });
  assert.ok(emojiNormalized?.prefix && emojiNormalized?.suffix);
  assert.equal([...emojiNormalized.prefix].length, 32);
  assert.equal([...emojiNormalized.suffix].length, 32);
  assert.equal(validateQuote(emojiNormalized), true);
  assert.equal(isPassageAnchorQuote(emojiNormalized), true);
  assert.doesNotThrow(() => encodeURIComponent(emojiNormalized.prefix!));
  assert.doesNotThrow(() => encodeURIComponent(emojiNormalized.suffix!));

  // Empty/blank exact returns undefined; empty prefix/suffix are omitted.
  assert.equal(normalizeAnchorQuote(undefined), undefined);
  assert.equal(normalizeAnchorQuote({ exact: "" }), undefined);
  assert.equal(normalizeAnchorQuote({ exact: "   " }), undefined);
  assert.deepEqual(normalizeAnchorQuote({ exact: "ok", prefix: "", suffix: "" }), { exact: "ok" });
});

test("toWebAnnotationTarget maps all 19 PassageAnchor kinds with E.10 compliance", () => {
  const uri = "https://workspace.example/resources/file-42";
  for (const anchor of ALL_19_ANCHORS) {
    const pinnedTarget = toWebAnnotationTarget(uri, anchor, "rev-9");
    assert.equal(validateTarget(pinnedTarget), true, `invalid pinned WebAnnotationTarget for ${anchor.kind}`);
    const unpinnedTarget = toWebAnnotationTarget(uri, anchor);
    assert.equal(validateTarget(unpinnedTarget), true, `invalid unpinned WebAnnotationTarget for ${anchor.kind}`);
    const specific = pinnedTarget as WebAnnotationSpecificResource;
    assert.equal(specific.type, "SpecificResource");
    assert.equal(specific.revision, "rev-9");
    assert.deepEqual(specific.state, { type: "TimeState", revision: "rev-9" });
  }

  // Whole-resource targets (`file` and `source`) map to the bare resource IRI without selector when unpinned,
  // and `SpecificResource` with `TimeState` and NO `selector` when pinned to a revision.
  assert.equal(toWebAnnotationTarget(uri, { kind: "file" }), uri);
  assert.equal(toWebAnnotationTarget(uri, { kind: "source", href: "#/sites/policy-1" }), uri);
  const pinnedFile = toWebAnnotationTarget(uri, { kind: "file" }, "rev-1") as WebAnnotationSpecificResource;
  assert.equal(pinnedFile.selector, undefined);
  const pinnedSource = toWebAnnotationTarget(uri, { kind: "source", href: "#/sites/policy-1" }, "rev-1") as WebAnnotationSpecificResource;
  assert.equal(pinnedSource.selector, undefined);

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

  // RFC 7111 borrowed syntax note + distinct `#sheet=` source on both `cell` and `range` so sheets never collide.
  const cellA = toWebAnnotationTarget("urn:ow:sheet:s1", {
    kind: "cell",
    sheetId: "Sheet A",
    row: 0,
    column: 2,
  }) as WebAnnotationSpecificResource;
  const cellB = toWebAnnotationTarget("urn:ow:sheet:s1", {
    kind: "cell",
    sheetId: "Sheet B",
    row: 0,
    column: 2,
  }) as WebAnnotationSpecificResource;
  assert.equal(cellA.source, "urn:ow:sheet:s1#sheet=Sheet%20A");
  assert.equal(cellB.source, "urn:ow:sheet:s1#sheet=Sheet%20B");
  assert.notEqual(cellA.source, cellB.source);
  assert.deepEqual(cellA.selector, {
    type: "FragmentSelector",
    value: "cell=1,3",
    conformsTo: RFC7111_CSV_CONFORMS_TO,
    note: RFC_7111_BORROWED_NOTE,
  });

  const rangeA = toWebAnnotationTarget("urn:ow:sheet:s1", {
    kind: "range",
    sheetId: "Q1-Plan",
    startRow: 0,
    endRow: 2,
    startColumn: 0,
    endColumn: 3,
  }) as WebAnnotationSpecificResource;
  assert.equal(rangeA.source, "urn:ow:sheet:s1#sheet=Q1-Plan");
  assert.deepEqual(rangeA.selector, {
    type: "FragmentSelector",
    value: "cell=1,1-3,4",
    conformsTo: RFC7111_CSV_CONFORMS_TO,
    note: RFC_7111_BORROWED_NOTE,
  });
  assert.match(RFC_7111_BORROWED_NOTE, /no W3C Web Annotation selector/i);
  assert.match(RFC_7111_BORROWED_NOTE, /RFC 7111/i);

  // Paragraph preserves `segmentId` and enforces `TextPositionSelector` `end >= start`.
  const paraTarget = toWebAnnotationTarget("urn:ow:doc:d1", {
    kind: "paragraph",
    start: 100,
    segmentId: "header-1",
    quote: { exact: "net 30 days", prefix: "Payment terms are ", suffix: " upon receipt." },
  }) as WebAnnotationSpecificResource;
  assert.ok(Array.isArray(paraTarget.selector));
  assert.deepEqual(paraTarget.selector[0], { type: "TextPositionSelector", start: 100, end: 111 });
  assert.deepEqual(paraTarget.selector[1], {
    type: "FragmentSelector",
    value: "segment=header-1",
    conformsTo: "https://open-workspace.dev/ns/anchor-fragment/v1",
  });
  assert.deepEqual(paraTarget.selector[2], {
    type: "TextQuoteSelector",
    exact: "net 30 days",
    prefix: "Payment terms are ",
    suffix: " upon receipt.",
  });
});

test("resolvePinnedAnchor enforces rights-first canRead, exact/moved/changed_readonly, and deleted vs version_not_retained (E.8)", async () => {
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

  // 0. Rights-first: `canRead() === false` short-circuits BEFORE `isDeleted`, `inspect`, quote search, or read-only fallback.
  let isDeletedCalled = false;
  let inspectCalled = false;
  const denied = await resolvePinnedAnchor(pinned, {
    canRead: () => false,
    isDeleted: () => { isDeletedCalled = true; return false; },
    async inspect() {
      inspectCalled = true;
      return {
        exists: true,
        readable: true,
        currentRevision: "rev-1",
        textAtPinned: "Option B",
        pinnedRevisionRetained: true,
      };
    },
  });
  assert.equal(denied.status, "unavailable");
  assert.equal(denied.reason, "unreadable");
  assert.equal(denied.unavailableReason, "unreadable");
  assert.equal(isDeletedCalled, false);
  assert.equal(inspectCalled, false);
  assert.equal(validateResolution(denied), true);

  // Anti-oracle: `inspection.readable === false` beats `exists: false` and blocks `isDeleted` when `canRead` is omitted.
  const unreadableEvenIfMissing = await resolvePinnedAnchor(pinned, {
    async inspect() { return { exists: false, readable: false }; },
  });
  assert.equal(unreadableEvenIfMissing.status, "unavailable");
  assert.equal(unreadableEvenIfMissing.reason, "unreadable");
  assert.equal(unreadableEvenIfMissing.unavailableReason, "unreadable");

  let unauthIsDeletedCalled = false;
  const unauthWithoutCanRead = await resolvePinnedAnchor(
    { resource: sampleResource, anchor: { kind: "file" } },
    {
      isDeleted: () => { unauthIsDeletedCalled = true; return true; },
      async inspect() { return { exists: false, readable: false }; },
    },
  );
  assert.equal(unauthWithoutCanRead.status, "unavailable");
  assert.equal(unauthWithoutCanRead.reason, "unreadable");
  assert.equal(unauthWithoutCanRead.unavailableReason, "unreadable");
  assert.equal(unauthIsDeletedCalled, false);

  // 1. Exact match on same revision with matching text.
  const exact = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
    isDeleted: () => false,
    async inspect() {
      return { exists: true, readable: true, currentRevision: "rev-1", textAtPinned: "Option B" };
    },
  });
  assert.equal(exact.status, "exact");
  assert.equal(validateResolution(exact), true);

  // 2a. Moved on newer revision: disambiguates second occurrence using prefix/suffix context.
  const movedDoc = "Sales rejected Option B earlier. Later, Finance prefers Option B for Q1.";
  const expectedOffset = movedDoc.indexOf("Finance prefers Option B") + "Finance prefers ".length;
  const moved = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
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

  // 2b. Moved even when `pinned.revision` is omitted and `textAtPinned` does NOT match `quote.exact`.
  const unpinnedMoved = await resolvePinnedAnchor(
    { resource: sampleResource, anchor: pinned.anchor },
    {
      canRead: () => true,
      async inspect() {
        return {
          exists: true,
          readable: true,
          textAtPinned: "stale offset text",
          currentText: movedDoc,
        };
      },
    },
  );
  assert.equal(unpinnedMoved.status, "moved");
  assert.equal(validateResolution(unpinnedMoved), true);

  // 3a. Changed read-only fallback when source changed and pinned historical revision is retained.
  const readonly = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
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

  // 3b. Changed read-only fallback when source is deleted but pinned revision is still retained (e.g. legal hold).
  const deletedButRetained = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
    isDeleted: () => true,
    async inspect() {
      return {
        exists: false,
        readable: true,
        pinnedRevisionRetained: true,
        pinnedRevisionText: "Option B",
      };
    },
  });
  assert.equal(deletedButRetained.status, "changed_readonly");
  assert.equal(deletedButRetained.resolvedRevision, "rev-1");
  assert.equal(validateResolution(deletedButRetained), true);

  // 4a. Unavailable: `deleted` (via `isDeleted: true` without retained revision).
  const deleted = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
    isDeleted: () => true,
    async inspect() {
      return { exists: false, readable: true, pinnedRevisionRetained: false };
    },
  });
  assert.equal(deleted.status, "unavailable");
  assert.equal(deleted.reason, "deleted");
  assert.equal(deleted.unavailableReason, "deleted");
  assert.equal(validateResolution(deleted), true);

  // 4b. Unavailable: `version_not_retained` (source still exists, changed, pinned revision not retained).
  const notRetained = await resolvePinnedAnchor(pinned, {
    canRead: () => true,
    isDeleted: () => false,
    async inspect() {
      return {
        exists: true,
        readable: true,
        currentRevision: "rev-4",
        currentText: "Rewritten.",
        pinnedRevisionRetained: false,
      };
    },
  });
  assert.equal(notRetained.status, "unavailable");
  assert.equal(notRetained.reason, "version_not_retained");
  assert.equal(notRetained.unavailableReason, "version_not_retained");
  assert.equal(validateResolution(notRetained), true);

  // 4c. Unavailable: `not_found`.
  const notFound = await resolvePinnedAnchor(
    { resource: sampleResource, anchor: { kind: "paragraph", start: 0, quote: { exact: "missing" } } },
    {
      canRead: () => true,
      async inspect() { return { exists: true, readable: true, structuralMatch: false, currentText: "other text" }; },
    },
  );
  assert.equal(notFound.status, "unavailable");
  assert.equal(notFound.reason, "not_found");
  assert.equal(notFound.unavailableReason, "not_found");
});

test("LEGACY_CITATION_SHAPES lists 10 unique unmigrated shapes and every path resolves to its exported declaration (E.12)", () => {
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
  assert.equal(new Set(LEGACY_CITATION_SHAPES.map((entry) => entry.name)).size, 10);
  assert.equal(new Set(LEGACY_CITATION_SHAPES.map((entry) => `${entry.path}:${entry.name}`)).size, 10);
  assert.deepEqual(LEGACY_CITATION_SHAPES.map((entry) => entry.name), expectedNames);

  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  for (const entry of LEGACY_CITATION_SHAPES) {
    const abs = resolve(repoRoot, entry.path);
    assert.equal(existsSync(abs), true, `missing file ${entry.path} for ${entry.name}`);
    const content = readFileSync(abs, "utf8");
    assert.match(content, new RegExp(`export\\s+(?:interface|type)\\s+${entry.name}\\b`), `${entry.name} not exported by ${entry.path}`);
  }
});

test("findQuoteInText disambiguates repeated quotes via prefix/suffix context and handles partial edits (E.8)", () => {
  // Unique occurrence returns exact start/end offsets.
  const single = findQuoteInText(
    "Manager note: 85% is fine, this order only, with a full year paid in advance.",
    { exact: "85% is fine, this order only, with a full year paid in advance" },
  );
  assert.ok(single);
  assert.equal(single.start, "Manager note: ".length);
  assert.equal(single.end, single.start + "85% is fine, this order only, with a full year paid in advance".length);
  assert.equal(single.exact, "85% is fine, this order only, with a full year paid in advance");

  // Three occurrences of "85%": prefix + suffix cleanly pick the middle or third occurrence.
  const multi = "Q1 floor: 85% minimum. Q2 quote: 85% with full prepayment. Q3 target: 85% standard.";
  const second = findQuoteInText(multi, { exact: "85%", prefix: "Q2 quote: ", suffix: " with full prepayment." });
  assert.ok(second);
  assert.equal(second.start, multi.indexOf("Q2 quote: 85%") + "Q2 quote: ".length);

  const third = findQuoteInText(multi, { exact: "85%", prefix: "Q3 target: ", suffix: " standard." });
  assert.ok(third);
  assert.equal(third.start, multi.indexOf("Q3 target: 85%") + "Q3 target: ".length);

  // Nearby prefix edit: remaining adjacent characters still outscore unrelated earlier occurrence.
  const edited = "Draft 85% baseline. Revised quote: 85% with full prepayment.";
  const partialPrefix = findQuoteInText(edited, {
    exact: "85%",
    prefix: "Original quote: ",
    suffix: " with full prepayment.",
  });
  assert.ok(partialPrefix);
  assert.equal(partialPrefix.start, edited.indexOf("Revised quote: 85%") + "Revised quote: ".length);

  // CJK + surrogate-pair context normalized to <= 32 code points.
  const cjk = "方案A：85%折扣（标准）。方案B：85%折扣（仅限本单，预付全年）。";
  const cjkMatch = findQuoteInText(cjk, { exact: "85%折扣", prefix: "方案B：", suffix: "（仅限本单" });
  assert.ok(cjkMatch);
  assert.equal(cjkMatch.start, cjk.indexOf("方案B：85%折扣") + "方案B：".length);

  // Missing / empty inputs return undefined cleanly.
  assert.equal(findQuoteInText(multi, { exact: "99%" }), undefined);
  assert.equal(findQuoteInText("", { exact: "85%" }), undefined);
  assert.equal(findQuoteInText(multi, { exact: "   " }), undefined);
  assert.equal(findQuoteInText(multi, undefined), undefined);

  // anchorQuoteOf extracts normalized quote for text-bearing anchors only.
  assert.deepEqual(anchorQuoteOf({ kind: "cell", sheetId: "s", row: 0, column: 0, quote: { exact: "85%", prefix: "x".repeat(40) } }), {
    exact: "85%",
    prefix: "x".repeat(32),
  });
  assert.equal(anchorQuoteOf({ kind: "file" }), undefined);
  assert.equal(anchorQuoteOf({ kind: "chart", sheetId: "s", chartId: "c1" }), undefined);
});

test("findQuoteInText handles CRLF/CR context, Unicode code-point comparison, and 500,000 repeated characters (E.8)", () => {
  // CRLF line endings normalize to LF so Section B disambiguates cleanly at exact offset 45.
  const crlfDoc = "Section A\r\n85% approved\r\nNotes A\r\nSection B\r\n85% approved\r\nNotes B";
  const crlfMatch = findQuoteInText(crlfDoc, {
    exact: "85% approved",
    prefix: "Section B\n",
    suffix: "\nNotes B",
  });
  assert.ok(crlfMatch);
  assert.equal(crlfMatch.start, 45);
  assert.equal(crlfDoc.slice(crlfMatch.start, crlfMatch.end), "85% approved");

  // Distinct astral emojis sharing the same UTF-16 high surrogate (\uD83D) must NOT falsely score +1.
  const emojiDoc = "\u{1F680}85% first | \u{1F600}85% second";
  const emojiMatch = findQuoteInText(emojiDoc, { exact: "85%", prefix: "\u{1F600}" });
  assert.ok(emojiMatch);
  assert.equal(emojiMatch.start, emojiDoc.indexOf("\u{1F600}85%") + "\u{1F600}".length);
  const unrelatedEmoji = findQuoteInText("\u{1F680}85%", { exact: "85%", prefix: "\u{1F600}" });
  assert.ok(unrelatedEmoji);
  assert.equal(unrelatedEmoji.score, 0, "distinct emojis sharing a high surrogate must score 0");

  // 500,000 repeated characters stay strictly bounded in time and memory.
  const repeated = "a".repeat(500_000);
  const startPartial = performance.now();
  const partial = findQuoteInText(repeated, { exact: "a", prefix: "zzz", suffix: "yyy" });
  const partialElapsed = performance.now() - startPartial;
  assert.ok(partial);
  assert.equal(partial.start, 0);
  assert.equal(partial.score, 0);
  assert.ok(partialElapsed < 250, `Expected bounded partial scan (<250ms), took ${partialElapsed.toFixed(1)}ms`);

  // Exact `prefix + exact + suffix` near the end of a 500,000-character repeated string still resolves instantly.
  const needlePos = 450_000;
  const withExact = `${"a".repeat(needlePos)}[CTX]a[/CTX]${"a".repeat(50_000)}`;
  const startExact = performance.now();
  const exact = findQuoteInText(withExact, { exact: "a", prefix: "[CTX]", suffix: "[/CTX]" });
  const exactElapsed = performance.now() - startExact;
  assert.ok(exact);
  assert.equal(exact.start, needlePos + "[CTX]".length);
  assert.equal(exact.end, exact.start + 1);
  assert.ok(exactElapsed < 250, `Expected fast exact scan (<250ms), took ${exactElapsed.toFixed(1)}ms`);
});

test("passageAnchorHref produces canonical deep links for mailPart, transcriptSegment, calendarEvent, task, and quoted Office files", () => {
  const mailHref = passageAnchorHref(
    { workspace: "default", type: "mail.message", id: '["alice@test","msg-1"]' },
    { kind: "mailPart", mailboxId: "alice@test", messageId: "msg-1", mimePart: "text/plain", startOffset: 12, quote: { exact: "85% approved", prefix: "Note: ", suffix: " today" } },
    { revision: "rev-mail" },
  );
  assert.equal(
    mailHref,
    "#/mail/message/msg-1?mailbox=alice%40test&part=text%2Fplain&offset=12&quote=85%25+approved&prefix=Note%3A+&suffix=+today&revision=rev-mail",
  );

  const txHref = passageAnchorHref(
    { workspace: "default", type: "transcription.transcript", id: "tx-1" },
    { kind: "transcriptSegment", callId: "call-1", transcriptRevision: "2", segmentId: "mic-1:0", startMs: 1010, endMs: 1080, quote: { exact: "Revised résumé." } },
    { passageId: "p-tx" },
  );
  assert.equal(
    txHref,
    "#/meet/transcript/tx-1/2?segment=mic-1%3A0&callId=call-1&startMs=1010&endMs=1080&quote=Revised+r%C3%A9sum%C3%A9.&passage=p-tx",
  );

  const calHref = passageAnchorHref(
    { workspace: "default", type: "calendar.event", id: "evt-1" },
    { kind: "calendarEvent", calendarId: "cal-1", eventId: "evt-1", occurrence: "2026-12-10T09:00:00Z" },
    { passageId: "p-cal" },
  );
  assert.equal(
    calHref,
    "#/calendar/day/2026-12-10?event=evt-1&calendar=cal-1&occurrence=2026-12-10T09%3A00%3A00Z&start=2026-12-10T09%3A00%3A00Z&passage=p-cal&anchor=1",
  );

  const taskHref = passageAnchorHref(
    { workspace: "default", type: "todos.todo", id: "todo-1" },
    { kind: "task", listId: "list-1", taskId: "todo-1" },
    { passageId: "p-todo" },
  );
  assert.equal(taskHref, "#/calendar/tasks/item/todo-1?list=list-1&anchor=1&passage=p-todo");

  const officeHref = passageAnchorHref(
    { workspace: "default", type: "drive.file", id: "doc-1" },
    { kind: "paragraph", start: 42, quote: { exact: "85% discount" } },
    { passageId: "p-doc", revision: "5" },
  );
  assert.equal(officeHref, "#/file/doc-1?passage=p-doc&revision=5&quote=85%25+discount&anchorKind=paragraph");

  // Decision evidence anchors have no knowledge passageId; revision, nativeRevision, docVersion, and cell coordinates must be preserved.
  const decisionCellHref = passageAnchorHref(
    { workspace: "default", type: "drive.file", id: "quote-1" },
    { kind: "cell", sheetId: "sheet-1", row: 4, column: 2, quote: { exact: "85% discount" } },
    { revision: "collab:7", docVersion: 2, viewSnapshot: true },
  );
  assert.equal(
    decisionCellHref,
    "#/file/quote-1?revision=collab%3A7&nativeRevision=7&docVersion=2&viewSnapshot=1&quote=85%25+discount&anchorKind=cell&sheet=sheet-1&row=4&col=2",
  );
});
