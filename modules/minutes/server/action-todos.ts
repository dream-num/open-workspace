import { createHash } from "node:crypto";
import type { MeetingSummary, SummaryItem, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { PeopleSearchResult } from "@open-workspace/core/people";
import type { MeetingActionProposal } from "@open-workspace/server-core/call-permissions";

export type QuotedName = { phrase: string; segmentId: string };

/** A model supplies words, never a user ID. Searching must include all exact matches to disambiguate a name. */
export async function suggestedOwner(quote: QuotedName, cited: TranscriptSegment[], find: (name: string) => Promise<PeopleSearchResult>): Promise<SummaryItem["suggestedOwner"]> {
  const name = quote.phrase.trim();
  const passage = cited.find(segment => segment.segmentId === quote.segmentId);
  if (!name || !passage) return;
  // Latin names must be whole words even when the surrounding sentence uses another script.
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const latin = "[\\p{Script=Latin}\\p{N}_]";
  const before = /^\p{Script=Latin}/u.test(name) ? `(?<!${latin})` : "";
  const after = /\p{Script=Latin}$/u.test(name) ? `(?!${latin})` : "";
  if (!new RegExp(before + escaped + after, "u").test(passage.text)) return;
  const matches = await find(name);
  const same = (value: string) => value.normalize("NFKC").toLowerCase() === name.normalize("NFKC").toLowerCase();
  const exact = matches.results.filter(person => person.kind === "person" && !person.guest && (same(person.name) || (person.email && same(person.email))));
  return { name, segmentId: quote.segmentId, ...(!matches.more && exact.length === 1 && { user: exact[0].id }) };
}

export function actionProposals(summary: MeetingSummary): MeetingActionProposal[] {
  const occurrences = new Map<string, number>();
  return summary.structuredResult.flatMap((point, item) => {
    if (point.kind !== "action" || !point.evidence.length) return [];
    // Passage IDs are retained when the transcript is proofread; other points can move between drafts.
    const evidence = JSON.stringify(point.evidence.map(cite => cite.segmentId).sort());
    const occurrence = occurrences.get(evidence) ?? 0;
    occurrences.set(evidence, occurrence + 1);
    const id = "minutes-" + createHash("sha256").update(JSON.stringify([summary.transcriptRef.id, evidence, occurrence])).digest("hex");
    return [{ id, item, at: point.evidence[0].startMs, title: point.text, owner: point.assigneeId ?? point.suggestedOwner?.user,
      due: point.dueDate ?? (point.dueCleared ? undefined : point.suggestedDue?.date) }];
  });
}
