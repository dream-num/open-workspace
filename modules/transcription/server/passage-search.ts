import type { Transcript, TranscriptMatches, TranscriptPassageSearch } from "@open-workspace/core/call-artifacts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { decodeCursor, encodeCursor, sortContext } from "@open-workspace/intl/paging";
import { searchQuery, searchRules } from "@open-workspace/intl/search";

export function matchingPassages(source: Transcript, input: TranscriptPassageSearch): TranscriptMatches {
  const question = searchQuery(input.query);
  if (question.empty) throw new WorkspaceError("invalid_input", "Enter words to find in this transcript.");
  const order = sortContext({ workspace: source.recordingRef.workspace, transcript: source.id, revision: source.revision, query: question.text });
  const place = input.cursor === undefined ? [0] : decodeCursor(order, input.cursor);
  const position = place[0];
  if (place.length !== 1 || typeof position !== "number" || !Number.isSafeInteger(position) || position < 0 || position > source.segments.length) {
    throw new WorkspaceError("invalid_input", "Use the next cursor returned by this transcript search.");
  }
  const limit = input.limit ?? 20, segments = [];
  for (let index = position; index < source.segments.length; index++) {
    const segment = source.segments[index];
    const rules = searchRules(segment.language);
    // Do not put private full passages in the process-wide text index cache.
    if (!question.match([{ field: "speech", original: segment.text, language: rules.language, terms: rules.terms(segment.text) }])) continue;
    if (segments.length === limit) return { revision: source.revision, segments, nextCursor: encodeCursor(order, [index]) };
    segments.push(segment);
  }
  return { revision: source.revision, segments };
}
