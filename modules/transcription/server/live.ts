import { randomUUID } from "node:crypto";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import type { Caption, LiveTranscriptSource } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { writeOggOpus } from "@open-workspace/core/ogg-opus";
import { LIVE_INTERPRETATION_USE, LIVE_VOICE_USE } from "@open-workspace/server-core/call-agents";
import type { CallHearing, CallHearingSession, Heard } from "@open-workspace/server-core/call-agents";
import type { ModelService, TranscriptStream } from "@open-workspace/server-core/models";

/*
 * Live recognition (MA2; AGH-112, AGH-303; docs/design/agent-host.md, sections 3, 4 and 7): what is heard in a call,
 * as captions, one utterance at a time on each person's microphone, through the use `transcription.live`.
 *
 * - Every text is a caption with its track's participant. Several people on one microphone stay that room, and
 *   nobody is guessed from a voice (AGH-112).
 * - Where the use's model gives words while audio arrives, a track is heard as 16-bit PCM and each utterance is a
 *   stream whose words are partial captions, then final ones. Where it answers at the end, a track is heard as the
 *   Opus it came as, wrapped in Ogg pages when the voice ends, and the caption comes final only. Nothing here decodes.
 * - An utterance is what the call voice service sends between a voice starting and ending on a track. Audio is in
 *   memory while it passes, and released when its utterance is recognized.
 * - It calls the model only with what was heard while the call was heard: the release of an utterance's file checks
 *   that again, and a stream ends with the hearing.
 */

export const LIVE_USE = "transcription.live";
/** The longest one utterance is before it is recognized and a new one begins: a provider's file limit is far above it. */
const UTTERANCE_MAX_MS = 30_000;
/** 16-bit PCM at 16 kHz, mono: what a streaming model is sent. */
const PCM = { mediaType: "audio/L16", sampleRate: 16_000, channels: 1 } as const;

/** The context recognition is asked in: the organization's own, for the call, metered as a workspace service. */
const systemContext = (workspace: string, call: string): ExecutionContext =>
  ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID(), correlationId: `rtc.call:${call}` });

/** A queue of PCM pieces a streaming recognition reads as they come. */
function pieces() {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined, ended = false;
  return {
    push(piece: Uint8Array) { if (!ended) { queue.push(piece); wake?.(); } },
    end() { ended = true; wake?.(); },
    async *read() {
      for (;;) {
        const next = queue.shift();
        if (next) { yield next; continue; }
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    },
  };
}

interface Utterance {
  id: string;
  participant: string;
  track: string;
  startAt: number;
  /** Original Opus packets or mono PCM for whole-utterance recognition. */
  packets: Uint8Array[];
  /** The PCM of an utterance streamed. */
  stream?: ReturnType<typeof pieces>;
  reading?: Promise<void>;
  rawPcm?: boolean;
  lease?: AbortSignal;
  pcm?: Uint8Array[];
  ended?: boolean;
}

/** Keeps final captions in the host's live transcript while the hosting agent takes notes (AGH-114). */
export interface LiveTranscriptKeeper {
  append(workspace: string, source: LiveTranscriptSource, segment: TranscriptSegment): Promise<void>;
}

export function liveRecognition(models: ModelService, log: (error: unknown, message: string) => void, now: () => number = Date.now, keeper?: LiveTranscriptKeeper): CallHearing {
  return {
    async ready(context, tracks) {
      const availability = await models.available(LIVE_USE, context);
      if (availability.state !== "ready") return { ready: false, reason: availability.reason ?? "Live captions are not turned on for this organization." };
      if (!models.hearing) return { ready: false, reason: "This workspace's models module cannot hear a call." };
      let how: { streams: boolean; concurrency: number };
      try { how = await models.hearing(LIVE_USE, context); } catch (error) { return { ready: false, reason: error instanceof Error ? error.message : String(error) }; }
      // Each microphone streamed holds a place on the connection while its person speaks: the call must fit (AGH-304).
      if (how.streams && tracks > how.concurrency) {
        return { ready: false, reason: `The speech model's connection takes ${how.concurrency} stream${how.concurrency === 1 ? "" : "s"} at once for this organization, and this call has ${tracks} microphones. An administrator raises its concurrency, or chooses another model.` };
      }
      return { ready: true };
    },

    async run(session: CallHearingSession) {
      const { workspace, signal } = session;
      const call = session.call.id;
      const context = systemContext(workspace, call);
      if (!models.hearing) throw new WorkspaceError("unsupported", "This workspace's models module cannot hear a call.");
      const how = await models.hearing(LIVE_USE, context);
      const questions = session.canHearPcm && await models.supports?.(LIVE_VOICE_USE, "live-voice", context);
      const interpret = session.canHearPcm && await models.supports?.(LIVE_INTERPRETATION_USE, "live-interpretation", context);
      const live = questions || interpret;
      await session.hearIn(how.streams || live ? "pcm16" : "opus");
      const speaking = new Map<string, Utterance>();
      const pending = new Set<Promise<void>>();
      const show = async (caption: Caption, track: string, pcm?: Uint8Array, lease?: AbortSignal) => {
        try {
          await session.caption(caption, pcm, { questions: !!questions, interpret: !!interpret, lease });
        } catch (error) {
          log(error, "Showing a caption failed");
          return;
        }
        // Only final captions while a hosting agent is taking notes enter the kept live transcript (AGH-114, HAT-32).
        if (!caption.final || !keeper) return;
        const source = session.kept();
        // A late recognition can arrive after note-taking has been enabled again.
        if (!source || caption.startAt < source.startedAt) return;
        const startMs = caption.startAt - source.startedAt;
        const endMs = Math.max(startMs + 1, (caption.endAt ?? now()) - source.startedAt);
        const segment: TranscriptSegment = {
          segmentId: caption.id, sourceTrack: track, startMs, endMs,
          speaker: { endpointId: caption.participant }, text: caption.text, language: caption.language?.trim() || "und",
        };
        await keeper.append(workspace, source, segment).catch((error) => log(error, "Keeping a live transcript passage failed"));
      };

      /** Recognizes an utterance sent whole, once its voice ended: one final caption. */
      async function whole(utterance: Utterance) {
        if (!utterance.packets.length) return;
        const pcm = utterance.rawPcm ? Buffer.concat(utterance.packets) : undefined;
        const { bytes, durationMs } = pcm ? { bytes: pcm, durationMs: pcm.length / 32 } : writeOggOpus(utterance.packets);
        utterance.packets = [];
        const result = await models.transcribe({
          use: LIVE_USE, priority: "interactive", signal,
          audio: { bytes, mediaType: pcm ? "audio/L16" : "audio/ogg", live: true, durationMs, async authorize() { if (signal.aborted) throw new WorkspaceError("forbidden", "The call is no longer heard."); } },
        }, context);
        const text = result.text.trim();
        if (text) await show({ id: utterance.id, participant: utterance.participant, text, final: true, startAt: utterance.startAt, endAt: now(), ...(result.language ? { language: result.language } : {}) }, utterance.track, utterance.lease && !utterance.lease.aborted ? pcm : undefined, utterance.lease);
      }
      /** Recognizes an utterance as it streams: partial captions of each segment, then final ones. */
      async function streamed(utterance: Utterance, stream: TranscriptStream) {
        const shown = new Map<number, { text: string; final: boolean }>();
        let final: Caption | undefined;
        for await (const piece of stream.text) {
          const segment = piece.segment ?? 0, text = piece.text.trim();
          const last = shown.get(segment);
          // A retried final must not wake the agent twice or displace buffered audio.
          if (!text || (last?.final && !piece.final) || (last?.text === text && last.final === piece.final)) continue;
          shown.set(segment, { text, final: piece.final });
          // A final segment may cover only part of the microphone turn. Confirm it is the only
          // segment before attaching audio. Otherwise publish ordinary text captions throughout.
          if (final) {
            await show(final, utterance.track);
            final = undefined;
            utterance.pcm = undefined;
          }
          const caption = { id: `${utterance.id}-${segment}`, participant: utterance.participant, text, final: piece.final, startAt: utterance.startAt, ...(piece.final ? { endAt: now() } : {}) };
          if (piece.final && utterance.ended && segment === 0 && shown.size === 1 && utterance.pcm) final = caption;
          else {
            if (piece.final) utterance.pcm = undefined;
            await show(caption, utterance.track);
          }
        }
        await stream.done;
        if (final) await show(final, utterance.track, utterance.pcm && !utterance.lease?.aborted ? Buffer.concat(utterance.pcm) : undefined, utterance.lease);
      }
      function begin(heard: Extract<Heard, { type: "audio" }>): Utterance {
        const utterance: Utterance = { id: randomUUID(), participant: heard.participant, track: heard.track, startAt: now(), packets: [] };
        speaking.set(heard.track, utterance);
        if (heard.format === "pcm16" && live) {
          utterance.rawPcm = true;
          utterance.lease = session.liveVoice?.();
          if (utterance.lease && how.streams) utterance.pcm = [];
        }
        if (heard.format === "pcm16" && (how.streams || !live)) {
          const stream = pieces();
          utterance.stream = stream;
          utterance.reading = models.streamTranscribe({ use: LIVE_USE, format: PCM, audio: stream.read(), signal }, context)
            .then((text) => streamed(utterance, text))
            .catch((error) => { if (!signal.aborted) log(error, "Recognizing an utterance failed"); });
        }
        return utterance;
      }
      function end(track: string) {
        const utterance = speaking.get(track);
        if (!utterance) return;
        speaking.delete(track);
        utterance.ended = true;
        const work = utterance.stream
          ? (utterance.stream.end(), utterance.reading!)
          : whole(utterance).catch((error) => { if (!signal.aborted) log(error, "Recognizing an utterance failed"); });
        pending.add(work);
        void work.finally(() => pending.delete(work));
      }

      for await (const heard of session.heard()) {
        if (heard.type === "audio") {
          const utterance = speaking.get(heard.track) ?? begin(heard);
          if (utterance.stream) {
            if (utterance.lease?.aborted) utterance.pcm = undefined;
            utterance.pcm?.push(heard.payload.slice());
            utterance.stream.push(heard.payload);
          }
          else utterance.packets.push(heard.payload.slice());
          if (now() - utterance.startAt >= UTTERANCE_MAX_MS) end(heard.track);
        } else if (heard.type === "voice") {
          if (!heard.speaking) end(heard.track);
        } else if (!heard.open) {
          end(heard.track);
        }
      }
      for (const track of [...speaking.keys()]) end(track);
      await Promise.all(pending);
    },
  };
}
