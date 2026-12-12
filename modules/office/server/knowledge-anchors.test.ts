import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverType } from "@univerjs/protocol";
import { isPassageAnchor, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import { findQuoteInText } from "@open-workspace/core/anchors";
import { officePassages } from "./knowledge.ts";
import { officeCanonicalPassages } from "./knowledge-canonical.ts";

test("Office indexing captures normalized quotes (prefix/suffix <= 32 code points) on paragraphs, cells, and comments", () => {
  const longBefore = "P".repeat(50);
  const longAfter = "S".repeat(50);
  const doc = officePassages("doc", {
    locale: "enUS",
    body: { dataStream: `${longBefore}\rOption B approved\r${longAfter}\r\n` },
  });
  const middle = doc.find((p) => p.text === "Option B approved");
  assert.ok(middle);
  assert.equal(middle.anchor.kind, "paragraph");
  assert.equal(isPassageAnchor(middle.anchor), true);
  if (middle.anchor.kind === "paragraph") {
    assert.ok(middle.anchor.quote);
    assert.equal(middle.anchor.quote.exact, "Option B approved");
    assert.ok(middle.anchor.quote.prefix && [...middle.anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
    assert.ok(middle.anchor.quote.suffix && [...middle.anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);
    assert.ok(middle.anchor.quote.prefix.endsWith("P\n"));
    assert.ok(middle.anchor.quote.suffix.startsWith("\nS"));
    // Passage coordinate key excludes variable quote text so IDs remain stable across edits.
    assert.equal(middle.key, JSON.stringify({ kind: "paragraph", start: middle.anchor.start }));
  }

  // Re-anchoring a moved duplicate paragraph using captured prefix/suffix disambiguates accurately.
  const duplicated = officePassages("doc", {
    locale: "enUS",
    body: { dataStream: "Section A\r85% approved\rNotes A\rSection B\r85% approved\rNotes B\r\n" },
  });
  const second = duplicated.filter((p) => p.text === "85% approved")[1];
  assert.ok(second && second.anchor.kind === "paragraph" && second.anchor.quote);
  const editedText = "Preamble\nSection A\n85% approved\nNotes A\nSection B\n85% approved\nNotes B";
  const matched = findQuoteInText(editedText, second.anchor.quote);
  assert.ok(matched);
  assert.equal(matched.start, editedText.indexOf("Section B\n85% approved") + "Section B\n".length);

  // Sheet cell + comment quote capture and coordinate key stability.
  const commentText = "85% is fine, this order only, with a full year paid in advance";
  const sheet = officePassages("sheet", {
    id: "quote-sheet",
    locale: "enUS",
    sheetOrder: ["s1"],
    sheets: {
      s1: {
        name: "Quote",
        cellData: { 0: { 0: { v: "85% discount" }, 1: { v: 100, f: "=A1" } } },
      },
    },
    resources: [{
      name: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN",
      data: JSON.stringify({
        s1: [{ id: "c1", threadId: "t1", ref: "A1", text: { dataStream: commentText } }],
      }),
    }],
  });
  const cellPassage = sheet.find((p) => p.anchor.kind === "cell" && !p.field);
  assert.ok(cellPassage && cellPassage.anchor.kind === "cell");
  assert.deepEqual(cellPassage.anchor.quote, { exact: "85% discount" });
  assert.equal(cellPassage.key, JSON.stringify({ kind: "cell", sheetId: "s1", row: 0, column: 0 }));

  const commentPassage = sheet.find((p) => p.anchor.kind === "comment");
  assert.ok(commentPassage && commentPassage.anchor.kind === "comment");
  assert.deepEqual(commentPassage.anchor.quote, { exact: commentText });
  assert.equal(commentPassage.key, JSON.stringify([{ kind: "comment", subUnitId: "s1", threadId: "t1", commentId: "c1" }, "comment"]));
});

test("officeCanonicalPassages captures comment quotes and excludes unanchored private worktree comments", async () => {
  const commentQuote = "85% is fine, this order only, with a full year paid in advance";
  const snapshot = {
    id: "file-quote",
    locale: "enUS",
    sheetOrder: ["sheet-1"],
    sheets: {
      "sheet-1": {
        name: "Quote",
        cellData: { 0: { 0: { v: "Standard 80%" } } },
      },
    },
    resources: [{
      name: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN",
      data: JSON.stringify({
        "sheet-1": [{ id: "reply-1", threadId: "thread-main", ref: "A1" }],
      }),
    }],
  };
  const fakeService = {
    dbAdapter: {
      async getUnit(_ctx: unknown, id: string) {
        if (id !== "file-quote") return null;
        return {
          unitID: "file-quote",
          type: UniverType.UNIVER_SHEET,
          headRevision: 3,
          metadata: { file: true, workspace: "default", kind: "sheet" },
        };
      },
    },
    async getUnitLoadDataWithBlocks() {
      return { targetRevision: 3, snapshot: {}, sheetBlocks: [], changesets: [] };
    },
  };
  let reads = 0;
  let currentText = commentQuote;
  let fail = false;
  let onRead: (() => void) | undefined;
  const fakeComments = {
    async listThreads() {
      reads++;
      if (fail) throw new Error("Comment storage unavailable");
      const text = currentText;
      onRead?.();
      return [
        {
          threadID: "thread-main",
          replyID: "reply-1",
          generation: 1,
          content: JSON.stringify({ dataStream: `${text}\r\n` }),
          solved: 0,
        },
        // Unanchored thread living only in a private agent worktree must stay excluded!
        {
          threadID: "thread-private-worktree",
          replyID: "reply-private",
          generation: 1,
          content: JSON.stringify({ dataStream: "Secret worktree comment\r\n" }),
          solved: 0,
        },
      ];
    },
  };
  const canonical = officeCanonicalPassages(
    fakeService as never,
    fakeComments as never,
    async () => snapshot,
  );
  const resource = { workspace: "default", type: "drive.file", id: "file-quote" };
  const readRevision = () => canonical.threadRevision("default", "file-quote", "thread-main");
  const [revisions, visible, hidden, other] = await Promise.all([
    canonical.revisions("default", ["file-quote"]),
    Promise.all(Array.from({ length: 1000 }, readRevision)),
    canonical.threadRevision("default", "file-quote", "thread-private-worktree"),
    canonical.threadRevision("other", "file-quote", "thread-main"),
  ]);
  const rev = revisions.get("file-quote");
  assert.ok(rev);
  assert.ok(visible.every(version => version === rev));
  assert.equal(hidden, undefined);
  assert.equal(other, undefined);
  assert.equal(reads, 1);

  const passages = await canonical.read(resource, rev);
  const comments = passages.filter((p) => p.field === "comment");
  assert.equal(comments.length, 1);
  assert.equal(comments[0].text, commentQuote);
  assert.deepEqual(comments[0].anchor, {
    kind: "comment",
    subUnitId: "sheet-1",
    threadId: "thread-main",
    commentId: "reply-1",
    quote: { exact: commentQuote },
  });
  assert.equal(passages.some((p) => p.text.includes("Secret worktree")), false);
  assert.equal(reads, 2);
  fail = true;
  await assert.rejects(readRevision(), /storage unavailable/);
  fail = false;
  // A write arriving during an in-flight read must observe a new snapshot.
  let afterEdit: ReturnType<typeof readRevision> | undefined;
  onRead = () => {
    onRead = undefined;
    currentText = "An edit in the next batch";
    afterEdit = readRevision();
  };
  assert.equal(await readRevision(), rev);
  assert.ok(afterEdit);
  assert.notEqual(await afterEdit, rev);
  await assert.rejects(canonical.read(resource, rev), { code: "precondition_failed" });

  const cells = passages.filter((p) => p.anchor.kind === "cell");
  assert.equal(cells.length, 1);
  assert.deepEqual(cells[0].anchor, {
    kind: "cell",
    sheetId: "sheet-1",
    row: 0,
    column: 0,
    quote: { exact: "Standard 80%" },
  });
});

test("Office quote capture runs in bounded linear time on a 2,000-paragraph document and preserves UTF-16 surrogate pairs", () => {
  const paragraphCount = 2_000;
  // Include astral emoji (surrogate pairs) so window boundaries land inside surrogate pairs if unclamped.
  const paragraphs = Array.from(
    { length: paragraphCount },
    (_, i) => `Paragraph ${i}: \u{1F680}`.repeat(4) + ` target-${i}`,
  );
  const dataStream = `${paragraphs.join("\r")}\r\n`;

  const startedAt = performance.now();
  const passages = officePassages("doc", { locale: "enUS", body: { dataStream } });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(passages.length, paragraphCount);
  assert.ok(elapsedMs < 2_000, `Expected bounded linear-time quote capture (<2000ms), took ${elapsedMs.toFixed(1)}ms`);

  const hasLoneSurrogate = (value: string) => {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
        else return true;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  for (const sample of [passages[0], passages[1], passages[1_000], passages[paragraphCount - 1]]) {
    assert.equal(sample.anchor.kind, "paragraph");
    if (sample.anchor.kind !== "paragraph") continue;
    assert.ok(sample.anchor.quote);
    assert.equal(sample.anchor.quote.exact, sample.text);
    if (sample.anchor.quote.prefix) {
      assert.ok([...sample.anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
      assert.equal(hasLoneSurrogate(sample.anchor.quote.prefix), false, "prefix must not split UTF-16 surrogate pairs");
    }
    if (sample.anchor.quote.suffix) {
      assert.ok([...sample.anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);
      assert.equal(hasLoneSurrogate(sample.anchor.quote.suffix), false, "suffix must not split UTF-16 surrogate pairs");
    }
  }
});
