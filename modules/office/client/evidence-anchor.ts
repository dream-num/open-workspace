import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";

/** Matches `normalizeDocStreamWithOffsets`: collapses `\r\n`/`\r` to `\n` and replaces other control chars with `" "`. */
function normalizeDocSegment(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f]/gu, " ");
}

export function buildOfficeCommentEvidenceTarget(input: {
  workspace: string;
  fileId: string;
  subUnitId: string;
  threadId: string;
  commentId: string;
  text?: string;
}): PinnedAnchor {
  const cleaned = input.text ? normalizeDocSegment(input.text).trim() : "";
  const quote = cleaned ? normalizeAnchorQuote({ exact: cleaned }) : undefined;
  return {
    resource: { workspace: input.workspace, type: FILE_RESOURCE_TYPE, id: input.fileId },
    anchor: {
      kind: "comment",
      subUnitId: input.subUnitId,
      threadId: input.threadId,
      commentId: input.commentId,
      ...(quote ? { quote } : {}),
    },
  };
}
