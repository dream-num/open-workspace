import { useSyncExternalStore } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { SPEECH_STATE, speechExcerpt, type SpeechState, type VoiceEngine } from "@open-workspace/core/voice";
import { COPILOT_SPEECH_USE, spokenText, type ReadAloudChoice, type RunView, type SpokenAnswer } from "@open-workspace/copilot-contracts";

/*
 * Copilot's answers read aloud (V5; VOI-022; docs/design/voice-input.md, section 7). One answer is read at a time,
 * kept outside the components as the conversation is, so that whatever ends the reading can reach it.
 *
 * - Reading starts by the person's act, the button under an answer, or by their saved choice of having each new
 *   answer read, and only while they have the conversation in front of them. It is off unless they turn it on.
 * - What reads is what the workspace says may: the organization's speech model, which the server calls with the
 *   answer's text, or this device's own voice. With the device, the text never leaves the page, and only a voice the
 *   browser says works on the device is used: the browser's default voice may be its maker's service, so a voice is
 *   always named. A maker's voice is used only where the workspace answered that the organization allows it.
 * - Reading stops at once on the stop control, on a new prompt, when the person types or speaks into the composer,
 *   and when they leave the conversation.
 * - What is read is the answer's text alone: the page gives the device's voice the run's answer without Markdown's
 *   marks, and the server takes the same from the run it is named.
 */

/** Why an answer was not read, where the server gave no reason of its own. */
export type ReadingProblem = "failed" | "nothing" | "noVoice";

export interface Reading {
  /** The run whose answer is being read, or was asked to be. */
  run?: string;
  phase?: "loading" | "speaking";
  /** What reads it. */
  engine?: VoiceEngine;
  /** Only the start of a long answer is read. */
  partial?: boolean;
  problem?: ReadingProblem;
  /** The workspace's own words for why nothing reads. */
  reason?: string;
  /** What would read now, as the workspace last said. */
  available?: SpeechState;
  /** The person's choice of having each new answer read. */
  choice?: ReadAloudChoice;
}

let state: Reading = {};
const listeners = new Set<() => void>();
const set = (next: Reading) => { state = next; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
export const useReading = () => useSyncExternalStore(subscribe, () => state);

/** What is speaking now, and how to silence it. */
let speaking: { stop(): void } | undefined;
/** Raised by everything that starts or ends a reading, so that an answer still on its way to the voice is dropped. */
let turn = 0;
/** How many views show the conversation: nothing is read by itself to a person who is not looking at it. */
const attending = new Map<symbol, number>();
let speakingFor: symbol | undefined;
let scopedReading: { id: string; answer: string } | undefined;
type ReadableAnswer = Pick<RunView, "id" | "answer" | "sourceSelection" | "searchSources">;

export function recheckSpokenSource(owner: symbol, id: string, answer?: string) {
  if (speakingFor === owner && scopedReading?.id === id && scopedReading.answer !== answer) stopReading();
}
/** A live call reads its own new answers without changing the person's read-aloud preference. */
let callConversation: symbol | undefined;
export function followCallAnswers(owner: symbol) {
  callConversation = owner;
  return () => { if (callConversation === owner) callConversation = undefined; };
}

const synthesis = () => typeof speechSynthesis === "undefined" ? undefined : speechSynthesis;

/** The device's voices. Browsers fill the list a moment after the page loads, so an empty one is asked once more. */
async function deviceVoices(): Promise<SpeechSynthesisVoice[]> {
  const speech = synthesis();
  if (!speech) return [];
  const now = speech.getVoices();
  if (now.length) return now;
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); speech.removeEventListener?.("voiceschanged", done); resolve(speech.getVoices()); };
    const timer = setTimeout(done, 300);
    speech.addEventListener?.("voiceschanged", done);
  });
}

/** Which kinds of voice this device has: one that reads on the device, one of its maker's service. */
const kindsOf = (voices: SpeechSynthesisVoice[]): VoiceEngine[] =>
  [...(voices.some((voice) => voice.localService) ? ["device" as const] : []), ...(voices.some((voice) => !voice.localService) ? ["vendor" as const] : [])];

/**
 * The voice to read with: one that works on the device unless the maker's service was allowed, in the page's
 * language where there is one, else the device's usual voice among those allowed.
 */
function voiceFor(voices: SpeechSynthesisVoice[], engine: VoiceEngine): SpeechSynthesisVoice | undefined {
  const allowed = voices.filter((voice) => engine === "vendor" || voice.localService);
  const language = (document.documentElement.lang || navigator.language).toLowerCase();
  const speaks = (voice: SpeechSynthesisVoice, tag: string) => voice.lang.toLowerCase().replace("_", "-").startsWith(tag);
  return allowed.find((voice) => voice.localService && speaks(voice, language)) ?? allowed.find((voice) => speaks(voice, language))
    ?? allowed.find((voice) => voice.localService && speaks(voice, language.split("-")[0])) ?? allowed.find((voice) => speaks(voice, language.split("-")[0]))
    ?? allowed.find((voice) => voice.localService && voice.default) ?? allowed.find((voice) => voice.localService) ?? allowed[0];
}

/** Asks the workspace what would read now, with the voices this device has. */
export async function refreshReading(): Promise<SpeechState | undefined> {
  const voices = kindsOf(await deviceVoices());
  const [available, choice] = await Promise.all([
    callCapability<SpeechState>(SPEECH_STATE, { use: COPILOT_SPEECH_USE, ...(voices.length ? { voices } : {}) }).catch(() => undefined),
    callCapability<ReadAloudChoice>("copilot.speech.get", {}).catch(() => undefined),
  ]);
  set({ ...state, available, choice: choice ?? state.choice });
  return available;
}

/** Ends whatever is being read, at once. */
export function stopReading() {
  turn += 1;
  speaking?.stop();
  speaking = undefined;
  speakingFor = undefined;
  scopedReading = undefined;
  if (state.run) set({ available: state.available, choice: state.choice });
}

/** Reads one answer aloud: by the person's act, or by `answered` below for their saved choice. */
export function read(run: ReadableAnswer, owner: symbol) {
  return speak(run, owner, () => callCapability<SpokenAnswer>("copilot.run.speak", { id: run.id }));
}

/** The server derives the invitation's opening from the owner's current notice. */
export function readCallOpening(id: string, deviceGreeting: string, owner: symbol) {
  return speak({ id, answer: deviceGreeting }, owner, () => callCapability<SpokenAnswer>("copilot.agent.call.speak", { id }));
}

async function speak(run: ReadableAnswer, owner: symbol, fromServer: () => Promise<SpokenAnswer>) {
  stopReading();
  speakingFor = owner;
  if (run.sourceSelection?.length || run.searchSources) scopedReading = { id: run.id, answer: run.answer };
  const mine = ++turn;
  // What the workspace last said holds through a reading; only what is read changes.
  const kept = () => ({ available: state.available, choice: state.choice });
  const fail = (problem: ReadingProblem, reason?: string) => { if (mine === turn) { speaking?.stop(); speaking = undefined; set({ ...kept(), run: run.id, problem, ...(reason ? { reason } : {}) }); } };
  const ended = () => { if (mine === turn) { speaking = undefined; set(kept()); } };
  set({ ...kept(), run: run.id, phase: "loading" });
  const available = await refreshReading();
  if (mine !== turn) return;
  if (available?.state !== "ready" || !available.engine) return fail("failed", available?.reason);
  const engine = available.engine;
  try {
    if (engine === "server") {
      const spoken = await fromServer();
      if (mine !== turn) return;
      const bytes = Uint8Array.from(atob(spoken.audio), (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: spoken.mediaType }));
      const audio = new Audio(url);
      speaking = { stop() { audio.onended = audio.onerror = null; audio.pause(); audio.removeAttribute("src"); URL.revokeObjectURL(url); } };
      audio.onended = () => { URL.revokeObjectURL(url); ended(); };
      audio.onerror = () => { URL.revokeObjectURL(url); fail("failed"); };
      await audio.play();
      if (mine === turn) set({ ...kept(), run: run.id, phase: "speaking", engine, ...(spoken.complete ? {} : { partial: true }) });
      return;
    }
    const speech = synthesis();
    const voice = voiceFor(await deviceVoices(), engine);
    if (mine !== turn) return;
    if (!speech || !voice) return fail("noVoice");
    if (run.sourceSelection?.length || run.searchSources) {
      const checked = await callCapability<{ run: RunView }>("copilot.run.read", { id: run.id });
      if (mine !== turn) return;
      if (!checked.run.answer || checked.run.answer !== run.answer) return fail("nothing");
    }
    const excerpt = speechExcerpt(spokenText(run.answer), available.maxCharacters);
    if (!excerpt.text) return fail("nothing");
    const utterance = new SpeechSynthesisUtterance(excerpt.text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onend = ended;
    // Cancelling is how a reading is stopped, and not a failure of the voice.
    utterance.onerror = (event) => { if (event.error === "canceled" || event.error === "interrupted") ended(); else fail("failed"); };
    speaking = { stop() { speech.cancel(); } };
    speech.cancel();
    speech.speak(utterance);
    set({ ...kept(), run: run.id, phase: "speaking", engine, ...(excerpt.complete ? {} : { partial: true }) });
  } catch (error) {
    fail("failed", error instanceof Error && error.name !== "NotAllowedError" && error.name !== "NotSupportedError" ? error.message : undefined);
  }
}

/** An answer arrived while its person follows the conversation: it is read if they chose to have answers read. */
export function answered(run: ReadableAnswer, owner: symbol) {
  if (owner !== callConversation && attending.has(owner) && state.choice?.readAloud && run.answer.trim()) void read(run, owner);
}

/** Saves the person's choice of having each new answer read aloud; a choice turned off ends the reading. */
export async function chooseReading(readAloud: boolean) {
  try {
    const choice = await callCapability<ReadAloudChoice>("copilot.speech.set", { readAloud });
    set({ ...state, choice });
    if (!choice.readAloud) stopReading();
  } catch {
    // Locked meanwhile, or out of reach: what holds is read again.
    await refreshReading();
  }
}

/** A view shows the conversation. What it returns is called when the view goes, which ends the reading. */
export function attend(owner: symbol): () => void {
  attending.set(owner, (attending.get(owner) ?? 0) + 1);
  void refreshReading();
  const refresh = () => { void refreshReading(); };
  window.addEventListener("focus", refresh);
  return () => {
    window.removeEventListener("focus", refresh);
    const left = (attending.get(owner) ?? 1) - 1;
    if (left) attending.set(owner, left);
    else {
      attending.delete(owner);
      if (speakingFor === owner) stopReading();
    }
  };
}
