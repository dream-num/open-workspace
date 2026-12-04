import { createHash } from "node:crypto";
import type { MeetingSummary, SummaryItem, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { PeopleSearchResult } from "@open-workspace/core/people";
import type { MeetingActionProposal } from "@open-workspace/server-core/call-permissions";
import type { MeetingSummaryRecord } from "./repository.ts";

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
  const normalize = (value: string) => value.trim().normalize("NFKC").toLowerCase();
  const label = normalize(name);
  const exact = matches.results.filter(person => {
    if (person.kind !== "person") return false;
    const full = normalize(person.name);
    return full === label || full.split(/\s+/u)[0] === label || (person.email && normalize(person.email) === label);
  });
  return { name, segmentId: quote.segmentId, ...(!matches.more && exact.length === 1 && !exact[0].guest && { user: exact[0].id }) };
}

function actions(items: SummaryItem[]) {
  const positions = new Map<string, number>();
  return items.flatMap((point, item) => {
    if (point.kind !== "action" || !point.evidence.length) return [];
    const evidence = JSON.stringify(point.evidence.map(cite => cite.segmentId).sort());
    const occurrence = positions.get(evidence) ?? 0;
    positions.set(evidence, occurrence + 1);
    return [{ point, item, evidence, slot: point.actionSlot ?? occurrence }];
  });
}

/** Exact earlier labels survive reordering. Remaining active slots follow edits; left-out slots stay reserved. */
export function anchorActions(items: SummaryItem[], previous?: Pick<MeetingSummaryRecord, "actionHistory" | "structuredResult">) {
  const prior = actions(previous?.structuredResult ?? []);
  const history = [...(previous?.actionHistory ?? [])];
  const remember = (evidence: string, title: string, slot: number) => {
    if (!history.some(old => old.evidence === evidence && old.title === title && old.slot === slot)) history.push({ evidence, title, slot });
  };
  for (const { evidence, point, slot } of prior) remember(evidence, point.text, slot);
  const entries = actions(items);
  for (const evidence of new Set(entries.map(entry => entry.evidence))) {
    const group = entries.filter(entry => entry.evidence === evidence);
    const known = history.filter(old => old.evidence === evidence);
    const used = new Set<number>();
    for (const { point } of group) {
      const same = known.find(old => old.title === point.text && !used.has(old.slot));
      if (same) { point.actionSlot = same.slot; used.add(same.slot); }
    }
    const available = prior.filter(old => old.evidence === evidence && !used.has(old.slot)).map(old => old.slot);
    let next = known.reduce((max, old) => Math.max(max, old.slot + 1), 0);
    for (const { point } of group) {
      point.actionSlot ??= available.shift() ?? next++;
      remember(evidence, point.text, point.actionSlot);
    }
  }
  return history;
}

/** A person's owner correction follows the same action through proofreading of other passages. */
export function retainOwners(items: SummaryItem[], previous: SummaryItem[], before: TranscriptSegment[], after: TranscriptSegment[]) {
  const unchanged = new Set<string>();
  const original = new Map(before.map(segment => [segment.segmentId, segment]));
  for (const segment of after) {
    const old = original.get(segment.segmentId);
    if (old && old.text === segment.text && old.speaker.confirmedUserId === segment.speaker.confirmedUserId) unchanged.add(segment.segmentId);
  }
  function unique(points: SummaryItem[]) {
    const result = new Map<string, SummaryItem | undefined>();
    for (const { point, evidence } of actions(points)) {
      const key = JSON.stringify([evidence, point.text]);
      result.set(key, result.has(key) ? undefined : point);
    }
    return result;
  }
  const earlier = unique(previous);
  for (const [key, point] of unique(items)) {
    const prior = earlier.get(key);
    if (!point || !prior || !point.evidence.every(cite => unchanged.has(cite.segmentId))) continue;
    if (prior.ownerCleared) point.ownerCleared = true;
    else if (prior.assigneeId) point.assigneeId = prior.assigneeId;
  }
}

export function actionProposals(summary: MeetingSummary): MeetingActionProposal[] {
  return actions(summary.structuredResult).map(({ item, point, evidence, slot }) => {
    const id = "minutes-" + createHash("sha256").update(JSON.stringify([summary.transcriptRef.id, evidence, slot])).digest("hex");
    return { id, item, at: point.evidence[0].startMs, title: point.text, owner: point.assigneeId ?? point.suggestedOwner?.user,
      due: point.dueDate ?? (point.dueCleared ? undefined : point.suggestedDue?.date),
      ...(point.acceptedInMeeting ? { acceptedInMeeting: true } : {}) };
  });
}
