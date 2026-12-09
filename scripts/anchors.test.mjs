import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LEGACY_CITATION_SHAPES, toWebAnnotationTarget } from "../platform/core/src/anchors.ts";
import { PASSAGE_ANCHOR_KINDS } from "../platform/core/src/knowledge.ts";
import { ANCHOR_REGISTRY, verifyAnchors } from "./anchors.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("Acceptance #6: baseline anchor three-piece check and E.12 legacy guard pass (exit 0)", () => {
  const result = verifyAnchors({ root });
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.equal(result.verifiedKinds.length, 17);
  assert.equal(result.pendingKinds.length, 2);
  assert.equal(result.legacyCount, 10);
  for (const kind of ["mailPart", "transcriptSegment", "calendarEvent", "task"]) {
    assert.ok(result.verifiedKinds.includes(kind), `Expected ${kind} to be verified`);
  }

  const stdout = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "scripts/anchors.mjs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(stdout, /Anchors hold: 17 verified kinds/);
  assert.match(stdout, /outsideRecord \(BP78\): declared, producer pending/);
  assert.match(stdout, /decision \(BP89\): declared, producer pending/);
  assert.match(stdout, /10\/10 legacy citation shapes/);
});

test("Acceptance #6: refuses synthetic extra PassageAnchor kind missing its producer", () => {
  const extraKind = "whiteboardStickyNote";
  const result = verifyAnchors({
    root,
    kinds: [...PASSAGE_ANCHOR_KINDS, extraKind],
    registry: {
      ...ANCHOR_REGISTRY,
      [extraKind]: {
        producer: undefined,
        navigation: { file: "modules/office/client/board.ts", symbols: ["focusPassage"] },
        navigationTest: { file: "tests/anchors-reanchor.spec.ts", symbols: ["boardElement"] },
        sampleAnchor: { kind: extraKind, id: "sticky-1" },
      },
    },
    mapToWebAnnotation: (uri, anchor, rev) =>
      anchor.kind === extraKind
        ? {
            type: "SpecificResource",
            source: uri,
            ...(rev ? { revision: rev, state: { type: "TimeState", revision: rev } } : {}),
            selector: {
              type: "FragmentSelector",
              value: "sticky=sticky-1",
              conformsTo: "https://open-workspace.dev/ns/anchor-fragment/v1",
            },
          }
        : toWebAnnotationTarget(uri, anchor, rev),
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((problem) => /whiteboardStickyNote/.test(problem) && /missing producer/i.test(problem)),
    `Expected missing producer error, got: ${result.problems.join("\n")}`,
  );
});

test("Acceptance #6: refuses PassageAnchor kind missing its navigation click-landing test", () => {
  const result = verifyAnchors({
    root,
    registry: {
      ...ANCHOR_REGISTRY,
      cell: {
        ...ANCHOR_REGISTRY.cell,
        navigationTest: { file: "tests/nonexistent-cell-navigation.spec.ts", symbols: ["cell"] },
      },
    },
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((problem) => /cell/.test(problem) && /missing navigation test/i.test(problem)),
    `Expected missing navigation test error, got: ${result.problems.join("\n")}`,
  );
});

test("Acceptance #6: refuses PassageAnchor kind missing its W3C Web Annotation mapping", () => {
  const result = verifyAnchors({
    root,
    mapToWebAnnotation: (uri, anchor, rev) =>
      anchor.kind === "comment" ? undefined : toWebAnnotationTarget(uri, anchor, rev),
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((problem) => /comment/.test(problem) && /missing.*Web Annotation mapping/i.test(problem)),
    `Expected missing Web Annotation mapping error, got: ${result.problems.join("\n")}`,
  );
});

test("Acceptance #6 (E.12): refuses adding an unmigrated 11th legacy citation shape and allows shapes wrapping PassageAnchor", () => {
  // 1. Growing LEGACY_CITATION_SHAPES to 11 entries is refused.
  const grown = verifyAnchors({
    root,
    legacyShapes: [
      ...LEGACY_CITATION_SHAPES,
      {
        name: "RogueCitation",
        path: "platform/core/src/knowledge.ts",
        targetContract: "PinnedAnchor",
        notes: "Unmigrated 11th shape",
      },
    ],
  });
  assert.equal(grown.ok, false);
  assert.ok(
    grown.problems.some((problem) => /11 entries \(max 10\)/.test(problem)),
    `Expected max-10 legacy count refusal, got: ${grown.problems.join("\n")}`,
  );

  // 2. Adding a new *Citation interface in platform/core/src without wrapping PassageAnchor is refused.
  const tempCoreDir = mkdtempSync(join(tmpdir(), "ow-bp86-core-"));
  try {
    writeFileSync(
      join(tempCoreDir, "rogue.ts"),
      "export interface RogueWidgetCitation {\n  url: string;\n  snippet: string;\n}\n",
      "utf8",
    );
    const rogueResult = verifyAnchors({ root, coreSrcDir: tempCoreDir });
    assert.equal(rogueResult.ok, false);
    assert.ok(
      rogueResult.problems.some((problem) => /RogueWidgetCitation/.test(problem) && /PassageAnchor/.test(problem)),
      `Expected E.12 refusal for RogueWidgetCitation, got: ${rogueResult.problems.join("\n")}`,
    );

    // 3. Adding an unmigrated `export type` alias or attempting a comment-only PassageAnchor bypass is refused.
    writeFileSync(
      join(tempCoreDir, "rogue.ts"),
      [
        "import type { PinnedAnchor } from './anchors.ts';",
        "export interface RogueCommentBypassCitation {",
        "  // TODO: migrate to PassageAnchor later (and } fake brace in comment)",
        "  url: string;",
        "}",
        "export type RogueAliasCitation = {",
        "  url: string;",
        "  snippet: string;",
        "}",
        "export type RogueInlineProvenance = { source: string }",
        "export interface SeparateUnifiedEvidence {",
        "  pinned: PinnedAnchor;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const rogueTypeResult = verifyAnchors({ root, coreSrcDir: tempCoreDir });
    assert.equal(rogueTypeResult.ok, false);
    assert.ok(
      rogueTypeResult.problems.some((problem) => /RogueCommentBypassCitation/.test(problem)),
      `Expected E.12 refusal for RogueCommentBypassCitation comment bypass, got: ${rogueTypeResult.problems.join("\n")}`,
    );
    assert.ok(
      rogueTypeResult.problems.some((problem) => /RogueAliasCitation/.test(problem)),
      `Expected E.12 refusal for RogueAliasCitation export type, got: ${rogueTypeResult.problems.join("\n")}`,
    );
    assert.ok(
      rogueTypeResult.problems.some((problem) => /RogueInlineProvenance/.test(problem)),
      `Expected E.12 refusal for RogueInlineProvenance export type, got: ${rogueTypeResult.problems.join("\n")}`,
    );

    // 4. Replacing them with shapes (interface + multi-property export type with semicolons) wrapping PinnedAnchor / PassageAnchor passes E.12 cleanly.
    writeFileSync(
      join(tempCoreDir, "rogue.ts"),
      [
        "import type { PassageAnchor, PinnedAnchor } from './anchors.ts';",
        "export interface UnifiedWidgetCitation {",
        "  pinned: PinnedAnchor;",
        "}",
        "export type UnifiedAliasCitation = {",
        "  label: string;",
        "  anchor: PassageAnchor;",
        "};",
      ].join("\n"),
      "utf8",
    );
    const unifiedResult = verifyAnchors({ root, coreSrcDir: tempCoreDir });
    assert.equal(unifiedResult.ok, true, unifiedResult.problems.join("\n"));
  } finally {
    rmSync(tempCoreDir, { recursive: true, force: true });
  }
});
