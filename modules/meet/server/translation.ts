import { randomUUID } from "node:crypto";
import { namesAgent } from "@open-workspace/core/agent-delegation";
import { CAPTION_LIMITS, type Caption, type CaptionTranslation, type SpokenInterpretation } from "@open-workspace/core/call-agent";
import {
  callTranslationCapabilities, LIVE_TRANSLATION_BOUNDS, withCaptionTranslation,
  type CallTranslationState, type TranslatedCaptionsResult,
} from "@open-workspace/core/call-translation";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { LIVE_INTERPRETATION_USE, type LiveQuestion, type CallAgents, type CallCaptionTranslator } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import type { TextTranslator } from "@open-workspace/server-core/translation";
import type { MeetRepository } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * Live translated captions and private spoken interpretation (MA11; requirements-agent-host, AGH-195 to AGH-197,
 * AGH-303; HAT-68 to HAT-70; docs/design/agent-host.md, section 15).
 *
 * - Each admitted participant chooses their own target caption language and optional spoken interpretation toggle
 *   independently (`meet.translation.set`, `meet.translation.get`). No other participant's captions or audio change.
 * - Translations call the organization's translator through `TEXT_TRANSLATOR` (`modules/translation`) and deduplicate
 *   per `(workspace, call, captionId, targetLanguage)` using both an in-flight coalescing map and the per-call
 *   `rtc_caption_translations` cache, which is deleted when the call ends (AGH-114).
 * - Hard invariant (AGH-197): original captions (`rtc_captions`) and kept transcripts (`transcription_transcripts`)
 *   always keep what was said in its original spoken language. Translations are attached alongside the original text.
 * - Spoken interpretation (AGH-196) synthesizes audio via `ModelService.speak` using `MEET_INTERPRETATION_SPEECH_USE`
 *   and caches audio in memory only while the call runs (never stored in DB or disk, never mixed into the room track).
 */

/** Shared by translated captions and the text stage of spoken interpretation (AGH-195). */
export const MEET_CAPTION_TRANSLATION_USE = "meet.captionTranslation";

/** The speech model use for private spoken interpretation of translated captions (AGH-196). */
export const MEET_INTERPRETATION_SPEECH_USE = "meet.interpretation";

const baseLanguage = (tag: string) => tag.split("-")[0].toLowerCase();

const forPerson = (context: ExecutionContext) => {
  if (namesAgent(context)) {
    throw new WorkspaceError("forbidden", "Captions and live translation are for a person admitted to the call, never an agent.");
  }
};

/** Lets an individual HTTP caller abort waiting without cancelling shared coalesced model work for other listeners. */
function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

const systemContext = (workspace: string, call: string): ExecutionContext => ({
  workspace,
  actor: SYSTEM_ACTOR,
  scopes: [],
  channel: "page",
  requestId: randomUUID(),
  correlationId: `rtc.call:${call}`,
});

export interface CallLiveTranslationOptions {
  repository: MeetRepository;
  calls: Calls;
  agents(): CallAgents | undefined;
  translator(): TextTranslator | undefined;
  models(): ModelService | undefined;
  events?: Pick<Events, "publish">;
  available?(context: ExecutionContext): Promise<Availability>;
}

export function createCallLiveTranslation(options: CallLiveTranslationOptions) {
  const { repository, calls, agents, translator, models, events, available } = options;

  /** In-flight deduplication for concurrent caption translations of the same `(workspace, call, captionId, targetLanguage)`. */
  const inFlightTranslations = new Map<string, Promise<CaptionTranslation | undefined>>();
  /** In-flight deduplication for concurrent spoken interpretation syntheses. */
  const inFlightInterpretations = new Map<string, Promise<SpokenInterpretation | undefined>>();
  /** Bounded in-memory interpretation audio cache (entry count + total byte cap; never written to DB/disk; evicted on call end). */
  const audioCache = new Map<string, { value: SpokenInterpretation; bytes: number }>();
  let audioCacheBytes = 0;
  // One lease per active call, never available to replay or a historical caption request.
  const recent = new Map<string, { id: string; participant: string; turn: LiveQuestion }>();

  function evictOldestAudio() {
    const oldest = audioCache.entries().next().value as [string, { value: SpokenInterpretation; bytes: number }] | undefined;
    if (!oldest) return;
    audioCache.delete(oldest[0]);
    audioCacheBytes = Math.max(0, audioCacheBytes - oldest[1].bytes);
  }

  function rememberAudio(key: string, value: SpokenInterpretation, bytes: number) {
    const existing = audioCache.get(key);
    if (existing) {
      audioCache.delete(key);
      audioCacheBytes = Math.max(0, audioCacheBytes - existing.bytes);
    }
    if (bytes > LIVE_TRANSLATION_BOUNDS.maxAudioCacheBytes) return;
    while (
      audioCache.size >= LIVE_TRANSLATION_BOUNDS.maxAudioCacheEntries
      || (audioCache.size > 0 && audioCacheBytes + bytes > LIVE_TRANSLATION_BOUNDS.maxAudioCacheBytes)
    ) {
      evictOldestAudio();
    }
    audioCache.set(key, { value, bytes });
    audioCacheBytes += bytes;
  }

  function forgetCall(workspace: string, call: string) {
    recent.delete(JSON.stringify([workspace, call]));
    const prefix = `${workspace}\0${call}\0`;
    for (const [key, entry] of [...audioCache.entries()]) {
      if (key.startsWith(prefix)) {
        audioCache.delete(key);
        audioCacheBytes = Math.max(0, audioCacheBytes - entry.bytes);
      }
    }
  }

  async function callsReady(context: ExecutionContext): Promise<Availability> {
    if (available) {
      const ready = await available(context);
      if (ready.state !== "ready") return ready;
    }
    if (!agents()) {
      return { state: "not_configured", reason: "Calls are not installed, so live translation is unavailable." };
    }
    return { state: "ready" };
  }

  async function translationAvailability(context: ExecutionContext): Promise<Availability> {
    const base = await callsReady(context);
    if (base.state !== "ready") return base;
    const service = translator();
    if (!service) {
      return { state: "not_configured", reason: "Translated captions need the translation module and a configured translator." };
    }
    return service.available(context, MEET_CAPTION_TRANSLATION_USE);
  }

  async function interpretationAvailability(context: ExecutionContext): Promise<Availability> {
    return speechAvailability(context, await translationAvailability(context));
  }

  async function speechAvailability(context: ExecutionContext, translated: Availability): Promise<Availability> {
    if (translated.state !== "ready") return translated;
    const modelService = models();
    if (!modelService) {
      return { state: "not_configured", reason: "Spoken interpretation needs the models module and a configured speech model." };
    }
    return modelService.available(MEET_INTERPRETATION_SPEECH_USE, context);
  }

  async function meetingLanguagesFor(workspace: string, call: string): Promise<{ caption?: string; transcription?: string } | undefined> {
    const origin = await calls.originOf?.(workspace, call);
    if (!origin || origin.type !== MEETING_ORIGIN) return undefined;
    const meeting = await repository.meeting(workspace, origin.id);
    if (!meeting?.languages || (!meeting.languages.caption && !meeting.languages.transcription)) return undefined;
    return {
      ...(meeting.languages.caption ? { caption: meeting.languages.caption } : {}),
      ...(meeting.languages.transcription ? { transcription: meeting.languages.transcription } : {}),
    };
  }

  function requireAgents(): CallAgents {
    const port = agents();
    if (!port || !port.captionPreference || !port.setCaptionPreference || !port.admittedCaptionsAfter || !port.captionById) {
      throw new WorkspaceError("not_configured", "Calls are not installed, so live translation is unavailable.");
    }
    return port;
  }

  function parseLanguage(tag: string): string {
    const canonical = canonicalize(tag);
    if (!canonical) throw new WorkspaceError("invalid_input", "Supply a well-formed BCP 47 language tag (for example zh-CN, es, fr or en).");
    return canonical;
  }

  async function translateCaption(
    workspace: string,
    call: string,
    caption: Caption,
    targetLanguage: string,
    context: ExecutionContext,
    signal?: AbortSignal,
    authorize?: () => Promise<void>,
  ): Promise<CaptionTranslation | undefined> {
    const canonical = parseLanguage(targetLanguage);
    if (!caption.text.trim()) return undefined;
    const sourceLang = caption.language ? canonicalize(caption.language) : undefined;
    if (sourceLang && baseLanguage(sourceLang) === baseLanguage(canonical)) return undefined;

    const port = agents();
    const cached = await port?.cachedCaptionTranslation?.(workspace, call, caption.id, canonical);
    if (cached) return cached;

    const key = `${workspace}\0${call}\0${caption.id}\0${canonical}`;
    const existing = inFlightTranslations.get(key);
    if (existing) return awaitWithSignal(existing, signal);

    const service = translator();
    if (!service) {
      throw new WorkspaceError("not_configured", "Translated captions need the translation module and a configured translator.");
    }

    // Shared in-flight translation runs detached from any single HTTP caller's AbortSignal so one disconnect never breaks coalesced listeners.
    const work = (async (): Promise<CaptionTranslation | undefined> => {
      const again = await port?.cachedCaptionTranslation?.(workspace, call, caption.id, canonical);
      if (again) return again;
      const result = await service.translate({
        text: caption.text,
        ...(sourceLang ? { from: sourceLang } : {}),
        to: canonical,
        ...(authorize ? { authorize } : {}),
      }, context, MEET_CAPTION_TRANSLATION_USE);
      if (result.sameLanguage) return undefined;
      const translation: CaptionTranslation = {
        language: canonical,
        text: result.text.slice(0, CAPTION_LIMITS.textLength),
        ...(result.from ? { from: result.from } : {}),
      };
      await port?.putCaptionTranslation?.(workspace, call, caption.id, translation).catch(() => undefined);
      return translation;
    })().finally(() => {
      inFlightTranslations.delete(key);
    });

    inFlightTranslations.set(key, work);
    return awaitWithSignal(work, signal);
  }

  async function interpretCaption(
    workspace: string,
    call: string,
    caption: Caption,
    targetLanguage: string,
    context: ExecutionContext,
    voice?: string,
    signal?: AbortSignal,
    authorize?: () => Promise<void>,
    live?: LiveQuestion,
  ): Promise<SpokenInterpretation | undefined> {
    const canonical = parseLanguage(targetLanguage);
    if (!caption.text.trim()) return undefined;

    const key = `${workspace}\0${call}\0${caption.id}\0${canonical}\0${voice ?? ""}`;
    const cached = audioCache.get(key);
    if (cached) return cached.value;

    const existing = inFlightInterpretations.get(key);
    if (existing) return awaitWithSignal(existing, signal);

    const modelService = models();
    if (!modelService) {
      throw new WorkspaceError("not_configured", "Spoken interpretation needs the models module and a configured speech model.");
    }

    // Shared in-flight interpretation runs detached from any single caller's AbortSignal.
    const work = (async (): Promise<SpokenInterpretation | undefined> => {
      let spokenText = caption.translation?.language === canonical ? caption.translation.text : undefined;
      if (!spokenText) {
        const translated = await translateCaption(workspace, call, caption, canonical, context, undefined, authorize);
        spokenText = translated?.text ?? caption.text;
      }
      const pcm = live?.read();
      const native = live && pcm && await modelService.supports?.(LIVE_INTERPRETATION_USE, "live-interpretation", context)
        ? await modelService.speak({
          use: LIVE_INTERPRETATION_USE, text: caption.text, language: canonical, liveInterpretation: pcm,
          signal: live.signal, priority: "interactive",
          async authorize() {
            if (!live.read()) throw new WorkspaceError("forbidden", "Live hearing has ended.");
          },
        }, context).catch(() => undefined)
        : undefined;
      if (live?.signal.aborted) return undefined;
      if (native?.transcript) spokenText = native.transcript;
      const spoken = native ?? await modelService.speak({
        use: MEET_INTERPRETATION_SPEECH_USE,
        text: spokenText,
        language: canonical,
        ...(voice ? { voice } : {}),
        priority: "interactive",
        ...(authorize ? { authorize } : {}),
      }, context);
      const audioBytes = spoken.bytes.byteLength;
      const interpretation: SpokenInterpretation = {
        captionId: caption.id,
        participant: caption.participant,
        ...(caption.byAgent ? { byAgent: true as const } : {}),
        language: canonical,
        text: spokenText,
        originalText: caption.text,
        audio: Buffer.from(spoken.bytes).toString("base64"),
        mediaType: spoken.mediaType,
        machineInterpretation: true as const,
      };
      rememberAudio(key, interpretation, audioBytes);
      return interpretation;
    })().finally(() => {
      inFlightInterpretations.delete(key);
    });

    inFlightInterpretations.set(key, work);
    return awaitWithSignal(work, signal);
  }

  async function buildState(context: ExecutionContext, call: string): Promise<CallTranslationState> {
    const port = requireAgents();
    const pref = await port.captionPreference!(context, call);
    const [translation, meetingLanguages] = await Promise.all([
      translationAvailability(context),
      meetingLanguagesFor(context.workspace, call),
    ]);
    const spokenInterpretation = await speechAvailability(context, translation);
    return {
      call,
      ...(pref.language ? { language: pref.language } : {}),
      interpretation: pref.interpretation,
      translation,
      spokenInterpretation,
      ...(meetingLanguages ? { meetingLanguages } : {}),
      transcriptPreservesOriginal: true,
    };
  }

  /** Enriches a list of captions with per-listener translations when the caller has a saved target language. */
  async function enrichForCaller(context: ExecutionContext, call: string, captions: Caption[], languageOverride?: string, signal?: AbortSignal): Promise<{ language?: string; captions: Caption[] }> {
    const port = requireAgents();
    const pref = await port.captionPreference!(context, call);
    const target = languageOverride !== undefined ? parseLanguage(languageOverride) : pref.language;
    if (!target || !captions.length) return { ...(target ? { language: target } : {}), captions };
    const avail = await translationAvailability(context);
    if (avail.state !== "ready") {
      if (languageOverride !== undefined) {
        throw new WorkspaceError(avail.state === "not_enabled" ? "not_enabled" : "not_configured", avail.reason ?? "No translator is configured for this organization.");
      }
      return { language: target, captions };
    }
    const authorize = async () => { await port.captionPreference!(context, call); };
    const translated = await Promise.all(captions.map(async (caption) => {
      try {
        const translation = await translateCaption(context.workspace, call, caption, target, context, signal, authorize);
        return withCaptionTranslation(caption, translation);
      } catch (error) {
        // A temporary model failure must not break catch-up for the original caption stream.
        if (!signal?.aborted && languageOverride === undefined && error instanceof WorkspaceError
          && (error.code === "unavailable" || error.code === "rate_limited" || error.code === "not_configured" || error.code === "not_enabled")) {
          return caption;
        }
        throw error;
      }
    }));
    return { language: target, captions: translated };
  }

  /** Hook registered with RTC signaling so live final captions are translated & interpreted per listener. */
  const hook: CallCaptionTranslator = {
    offerAudio(workspace, call, caption, turn) {
      if (turn.signal.aborted || caption.byAgent || !caption.final) return;
      const key = JSON.stringify([workspace, call]);
      const item = { id: caption.id, participant: caption.participant, turn };
      recent.set(key, item);
      setTimeout(() => { if (recent.get(key) === item) recent.delete(key); }, 5000).unref();
    },
    // Saved listener choices can outlive an administrator's decision to disable a feature.
    // Check before even reading the cache, once per target language, outside the media path.
    async translateCaption(workspace, call, caption, targetLanguage) {
      const context = systemContext(workspace, call);
      if ((await translationAvailability(context)).state !== "ready") return undefined;
      return translateCaption(workspace, call, caption, targetLanguage, context);
    },
    async interpretCaption(workspace, call, caption, targetLanguage) {
      const context = systemContext(workspace, call);
      if ((await interpretationAvailability(context)).state !== "ready") return undefined;
      const item = recent.get(JSON.stringify([workspace, call]));
      const live = item && item.id === caption.id && item.participant === caption.participant ? item.turn : undefined;
      return interpretCaption(workspace, call, caption, targetLanguage, context, undefined, undefined, undefined, live);
    },
  };

  const get: Capability<{ call: string }, CallTranslationState> = {
    definition: callTranslationCapabilities.get,
    availability: callsReady,
    async run({ call }, context) {
      forPerson(context);
      return buildState(context, call);
    },
  };

  const set: Capability<{ call: string; language?: string | null; interpretation?: boolean }, CallTranslationState> = {
    definition: callTranslationCapabilities.set,
    availability: callsReady,
    async run(input, context) {
      forPerson(context);
      const port = requireAgents();
      // Verify admission and workspace isolation before checking or changing anything.
      const current = await port.captionPreference!(context, input.call);
      let nextLanguage: string | null | undefined;
      if (input.language === null) {
        nextLanguage = null;
      } else if (input.language !== undefined) {
        const canonical = parseLanguage(input.language);
        const avail = await translationAvailability(context);
        if (avail.state !== "ready") {
          throw new WorkspaceError(avail.state === "not_enabled" ? "not_enabled" : "not_configured", avail.reason ?? "No translator is configured for this organization.");
        }
        nextLanguage = canonical;
      }
      const effectiveLanguage = nextLanguage === undefined ? current.language : (nextLanguage ?? undefined);
      if (input.interpretation === true) {
        if (!effectiveLanguage) {
          throw new WorkspaceError("invalid_input", "Choose a target language before enabling spoken interpretation.");
        }
        const avail = await interpretationAvailability(context);
        if (avail.state !== "ready") {
          throw new WorkspaceError(avail.state === "not_enabled" ? "not_enabled" : "not_configured", avail.reason ?? "Spoken interpretation is not configured for this organization.");
        }
      }
      const saved = await port.setCaptionPreference!(context, input.call, {
        ...(nextLanguage !== undefined ? { language: nextLanguage } : {}),
        ...(input.interpretation !== undefined ? { interpretation: input.interpretation } : {}),
      });
      await events?.publish(context, "meet.translation.changed", {
        call: input.call,
        participant: saved.participant,
        language: saved.preference.language ?? null,
        interpretation: saved.preference.interpretation,
      }, { subject: input.call });
      return buildState(context, input.call);
    },
  };

  const captions: Capability<{ call: string; language?: string; after?: number; limit?: number }, TranslatedCaptionsResult> = {
    definition: callTranslationCapabilities.captions,
    availability: translationAvailability,
    async run({ call, language, after, limit }, context, signal) {
      forPerson(context);
      const port = requireAgents();
      const page = await port.admittedCaptionsAfter!(context, call, after, limit);
      const enriched = await enrichForCaller(context, call, page.captions, language, signal);
      const meetingLanguages = await meetingLanguagesFor(context.workspace, call);
      return {
        call,
        ...(enriched.language ? { language: enriched.language } : {}),
        captions: enriched.captions,
        position: page.position,
        ...(meetingLanguages ? { meetingLanguages } : {}),
      };
    },
  };

  const interpret: Capability<{ call: string; caption: string; language?: string; voice?: string }, SpokenInterpretation> = {
    definition: callTranslationCapabilities.interpret,
    availability: interpretationAvailability,
    async run({ call, caption: captionId, language, voice }, context, signal) {
      forPerson(context);
      const port = requireAgents();
      const pref = await port.captionPreference!(context, call);
      const target = language !== undefined ? parseLanguage(language) : pref.language;
      if (!target) {
        throw new WorkspaceError("invalid_input", "Choose a target language before requesting spoken interpretation.");
      }
      const avail = await interpretationAvailability(context);
      if (avail.state !== "ready") {
        throw new WorkspaceError(avail.state === "not_enabled" ? "not_enabled" : "not_configured", avail.reason ?? "Spoken interpretation is not configured for this organization.");
      }
      const found = await port.captionById!(context, call, captionId);
      if (!found) {
        throw new WorkspaceError("not_found", "This caption is unavailable to you in this call.");
      }
      const authorize = async () => {
        const still = await port.captionById!(context, call, captionId);
        if (!still) throw new WorkspaceError("forbidden", "You no longer have access to this call's captions.");
      };
      const result = await interpretCaption(context.workspace, call, found, target, context, voice, signal, authorize);
      if (!result) {
        throw new WorkspaceError("invalid_input", "This caption has no words to interpret.");
      }
      return result;
    },
  };

  return {
    hook,
    enrichForCaller,
    forgetCall,
    close() { recent.clear(); audioCache.clear(); audioCacheBytes = 0; inFlightTranslations.clear(); inFlightInterpretations.clear(); },
    capabilities: [get, set, captions, interpret] as Capability[],
  };
}
