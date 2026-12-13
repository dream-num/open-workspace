import type { IChangeset } from "@univerjs/protocol";
import { AddCommentMutation } from "@univerjs/thread-comment";
import { CollabError, materializeDocCommentAnchors, type IDocCommentAnchorSource } from "@univerjs-pro/collaboration-service";

export async function attachDocCommentAnchors(changeset: IChangeset, source: IDocCommentAnchorSource) {
  for (const mutation of changeset.mutations) {
    if (mutation.id !== AddCommentMutation.id) continue;
    let params;
    try { params = JSON.parse(mutation.data); } catch { throw new CollabError("INVALID_REQUEST", "Invalid document comment."); }
    // Normalize requests from tabs opened before the SDK upgrade. Both versions go through the same authorization.
    if (params?.workspaceDocAnchor === true) {
      delete params.workspaceDocAnchor;
      params.deriveDocumentCommentAnchor = true;
      mutation.data = JSON.stringify(params);
    }
  }
  return materializeDocCommentAnchors(changeset, source);
}
