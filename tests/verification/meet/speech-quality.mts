import assert from "node:assert/strict";

export interface ReferencePassage { startMs: number; endMs: number; speaker: string; text: string }
interface Passage { startMs: number; endMs: number; label?: string; marks?: string[]; text: string }

function tokens(text: string) {
  return text.normalize("NFKC").replaceAll("[UNK]", "").toLowerCase()
    .match(/\p{Script=Han}|[\p{Script=Latin}\p{N}]+(?:['’][\p{Script=Latin}\p{N}]+)*/gu) ?? [];
}

function distance(reference: string[], actual: string[]) {
  let previous = Array.from({ length: actual.length + 1 }, (_, index) => index);
  for (const token of reference) {
    const row = [previous[0] + 1];
    for (let i = 0; i < actual.length; i++) {
      row.push(Math.min(row[i] + 1, previous[i + 1] + 1, previous[i] + Number(actual[i] !== token)));
    }
    previous = row;
  }
  return { errors: previous[actual.length], units: reference.length };
}

export function scoreConversation(reference: ReferencePassage[], actual: Passage[]) {
  const expected = tokens(reference.map(p => p.text).join(" ")), got = tokens(actual.map(p => p.text).join(" "));
  const han = (s: string) => /\p{Script=Han}/u.test(s);
  const latin = (s: string) => !han(s);
  const speakers = [...new Set(reference.map(p => p.speaker))];
  assert.equal(speakers.length, 2);
  const voices = [...new Set(actual.map(p => p.label).filter((v): v is string => v !== undefined))];
  const durationMs = Math.max(...reference.map(p => p.endMs));
  const counts = speakers.map(() => new Map<string, number>());
  let singleMs = 0, labelledMs = 0, referenceOverlapMs = 0, markedOverlapMs = 0, falseOverlapMs = 0, uncertainMs = 0;
  for (let at = 0; at < durationMs; at += 10) {
    const mid = at + 5;
    const active = [...new Set(reference.filter(p => p.startMs <= mid && mid < p.endMs).map(p => p.speaker))];
    const result = actual.filter(p => p.startMs <= mid && mid < p.endMs);
    const overlap = result.some(p => p.marks?.includes("overlap"));
    if (active.length === 2) {
      referenceOverlapMs += 10;
      if (overlap) markedOverlapMs += 10;
      continue;
    }
    if (overlap) falseOverlapMs += 10;
    if (!active.length) continue;
    singleMs += 10;
    if (result.some(p => p.marks?.includes("uncertainSpeaker"))) uncertainMs += 10;
    const labels = new Set(result.map(p => p.label));
    if (labels.size !== 1) continue;
    const [label] = labels;
    if (label === undefined) continue;
    labelledMs += 10;
    const totals = counts[speakers.indexOf(active[0])];
    totals.set(label, (totals.get(label) ?? 0) + 10);
  }
  // Pick one distinct anonymous output per reference speaker; over-clustering stays an error.
  let correctMs = 0;
  for (const first of [...voices, undefined]) for (const second of [...voices, undefined]) {
    if (first !== undefined && first === second) continue;
    correctMs = Math.max(correctMs, (first ? counts[0].get(first) ?? 0 : 0) + (second ? counts[1].get(second) ?? 0 : 0));
  }
  return { durationMs, referencePassages: reference.length, returnedPassages: actual.length,
    englishWords: distance(expected.filter(latin), got.filter(latin)), hanCharacters: distance(expected.filter(han), got.filter(han)),
    mixedTokens: distance(expected, got), referenceSpeakers: speakers.length, estimatedVoices: voices.length,
    singleMs, correctMs, wrongMs: labelledMs - correctMs, unlabelledMs: singleMs - labelledMs, uncertainMs,
    referenceOverlapMs, markedOverlapMs, falseOverlapMs };
}
