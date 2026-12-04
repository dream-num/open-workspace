import { randomUUID } from "node:crypto";
import type { Caption } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { writeOggOpus } from "@open-workspace/core/ogg-opus";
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
  startAt: number;
  /** The Opus packets of an utterance sent whole, and their length. */
  packets: Uint8Array[];
  /** The PCM of an utterance streamed. */
  stream?: ReturnType<typeof pieces>;
  reading?: Promise<void>;
}

export function liveRecognition(models: ModelService, log: (error: unknown, message: string) => void, now: () => number = Date.now): CallHearing {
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
      await session.hearIn(how.streams ? "pcm16" : "opus");
      const speaking = new Map<string, Utterance>();
      const pending = new Set<Promise<void>>();
      const show = (caption: Caption) => session.caption(caption).catch((error) => log(error, "Showing a caption failed"));

      /** Recognizes an utterance sent whole, once its voice ended: one final caption. */
      async function whole(utterance: Utterance) {
        if (!utterance.packets.length) return;
        const { bytes, durationMs } = writeOggOpus(utterance.packets);
        utterance.packets = [];
        const result = await models.transcribe({
          use: LIVE_USE, priority: "interactive", signal,
          audio: { bytes, mediaType: "audio/ogg", live: true, durationMs, async authorize() { if (signal.aborted) throw new WorkspaceError("forbidden", "The call is no longer heard."); } },
        }, context);
        const text = result.text.trim();
        if (text) await show({ id: utterance.id, participant: utterance.participant, text, final: true, startAt: utterance.startAt, endAt: now(), ...(result.language ? { language: result.language } : {}) });
      }
      /** Recognizes an utterance as it streams: partial captions of each segment, then final ones. */
      async function streamed(utterance: Utterance, stream: TranscriptStream) {
        const shown = new Map<number, string>();
        for await (const piece of stream.text) {
          const segment = piece.segment ?? 0, text = piece.text.trim();
          if (!text || (!piece.final && shown.get(segment) === text)) continue;
          shown.set(segment, text);
          await show({ id: `${utterance.id}-${segment}`, participant: utterance.participant, text, final: piece.final, startAt: utterance.startAt, ...(piece.final ? { endAt: now() } : {}) });
        }
        await stream.done;
      }
      function begin(heard: Extract<Heard, { type: "audio" }>): Utterance {
        const utterance: Utterance = { id: randomUUID(), participant: heard.participant, startAt: now(), packets: [] };
        speaking.set(heard.track, utterance);
        if (heard.format === "pcm16") {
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
        const work = utterance.stream
          ? (utterance.stream.end(), utterance.reading!)
          : whole(utterance).catch((error) => { if (!signal.aborted) log(error, "Recognizing an utterance failed"); });
        pending.add(work);
        void work.finally(() => pending.delete(work));
      }

      for await (const heard of session.heard()) {
        if (heard.type === "audio") {
          const utterance = speaking.get(heard.track) ?? begin(heard);
          if (utterance.stream) utterance.stream.push(heard.payload);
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
