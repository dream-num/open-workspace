import { setImmediate as nextTurn } from "node:timers/promises";
import type { Transcript, TranscriptMatches, TranscriptPassageSearch } from "@open-workspace/core/call-artifacts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { decodeCursor, encodeCursor, sortContext } from "@open-workspace/intl/paging";
import { searchQuery, searchRules } from "@open-workspace/intl/search";

export async function matchingPassages(source: Transcript, input: TranscriptPassageSearch, recheck: () => Promise<void>, signal?: AbortSignal): Promise<TranscriptMatches> {
  signal?.throwIfAborted();
  const question = searchQuery(input.query);
  if (question.empty) throw new WorkspaceError("invalid_input", "Enter words to find in this transcript.");
  const order = sortContext({ workspace: source.recordingRef?.workspace ?? source.liveSource?.call ?? source.id, transcript: source.id, revision: source.revision, query: question.text });
  const place = input.cursor === undefined ? [0] : decodeCursor(order, input.cursor);
  const position = place[0];
  if (place.length !== 1 || typeof position !== "number" || !Number.isSafeInteger(position) || position < 0 || position > source.segments.length) {
    throw new WorkspaceError("invalid_input", "Use the next cursor returned by this transcript search.");
  }
  const limit = input.limit ?? 20, segments = [];
  let nextCursor: string | undefined, yielded = false;
  for (let index = position; index < source.segments.length; index++) {
    // A search with few matches may examine an entire long meeting. Let other requests, including revocation, run.
    if (index > position && (index - position) % 64 === 0) {
      await nextTurn(undefined, { signal });
      yielded = true;
    }
    const segment = source.segments[index];
    const rules = searchRules(segment.language);
    // Do not put private full passages in the process-wide text index cache.
    if (!question.match([{ field: "speech", original: segment.text, language: rules.language, terms: rules.terms(segment.text) }])) continue;
    if (segments.length === limit) {
      nextCursor = encodeCursor(order, [index]);
      break;
    }
    segments.push(segment);
  }
  if (yielded) await recheck();
  signal?.throwIfAborted();
  return { revision: source.revision, segments, ...(nextCursor && { nextCursor }) };
}
