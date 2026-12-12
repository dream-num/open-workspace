import type { IDocumentData } from "@univerjs/core";
import type { IChangeset } from "@univerjs/protocol";
import { AddCommentMutation } from "@univerjs/thread-comment";
import * as collaboration from "@univerjs-pro/collaboration-service";

type AnchorSource = {
  userID: string;
  readDocument(unitID: string, revision: number): Promise<IDocumentData>;
  ownsRootComment(unitID: string, threadID: string, commentID: string, userID: string): Promise<boolean>;
};

// Keep older SDK pins loadable until the paired client and service release is available.
const sdk: { materializeDocCommentAnchors?: (changeset: IChangeset, source: AnchorSource) => Promise<boolean> } = collaboration as object;

export async function attachDocCommentAnchors(changeset: IChangeset, source: AnchorSource) {
  for (const mutation of changeset.mutations) {
    if (mutation.id !== AddCommentMutation.id) continue;
    let params;
    try { params = JSON.parse(mutation.data); } catch { throw new collaboration.CollabError("INVALID_REQUEST", "Invalid document comment."); }
    // Normalize requests from tabs opened before the SDK upgrade. Both versions go through the same authorization.
    if (params?.workspaceDocAnchor === true) {
      delete params.workspaceDocAnchor;
      params.deriveDocumentCommentAnchor = true;
      mutation.data = JSON.stringify(params);
    }
    if (params?.deriveDocumentCommentAnchor === true && !sdk.materializeDocCommentAnchors) {
      throw new collaboration.CollabError("INVALID_REQUEST", "The installed collaboration service does not support document comment anchors.");
    }
  }
  return sdk.materializeDocCommentAnchors?.(changeset, source) ?? false;
}
