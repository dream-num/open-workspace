import { createHash, createHmac, randomUUID } from "node:crypto";
import { callOver, type ListeningState } from "@open-workspace/core/call";
import type { Caption, LiveTranscriptSource } from "@open-workspace/core/call-agent";
import type { CallVoiceNode, VoiceFormat } from "@open-workspace/core/call-voice-service";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { exitAddressAllowed, loopbackAddress, type MediaSrtpParameters } from "@open-workspace/core/media-service";
import type { CallExits, CallTrack } from "@open-workspace/server-core/call-exits";
import type { CallHearing, CallHearingSession, Heard } from "@open-workspace/server-core/call-agents";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { callView, listeningViews } from "./call-service.ts";
import { CallVoiceError, callVoiceClient, type CallVoiceClient } from "./call-voice-client.ts";
import type { Captions } from "./captions.ts";
import type { RtcRepository } from "./repository.ts";

/*
 * Hearing a call (MA2; AGH-110 to AGH-114, AGH-304; docs/design/agent-host.md, sections 2 to 4 and 7). The holding of a
 * call's voice session carries it: while anyone reads captions or an agent hears the room, each person's microphone is
 * sent from the media service through an exit to the call voice service, which sends what is voiced on one stream
 * opened with the holding's fence, and the transcription module's part turns it into captions.
 *
 * - Nothing is heard while nobody needs it: no exit is made, no session is open at the call voice service, and the
 *   speech engine is given nothing (AGH-111). Once the last reader turns captions off, and no agent hears, the exits
 *   are closed and the service's session with them within a second.
 * - A track is a person's microphone, never an agent's: an agent's own voice is never heard as a speaker's (AGH-027).
 *   Each is heard apart and named by its participant (AGH-112). A muted microphone's producer is paused and sends
 *   nothing, so it is not heard.
 * - The address a track is sent to comes from the call voice service and from nobody else, and is used only where
 *   the deployment allows it (`rtc.callVoiceAddresses`); off the media service's host the exit carries SRTP.
 * - A track is heard as the Opus it came as, or as PCM where the recognition part asks for it (`hearIn`), and as PCM
 *   where its sender writes no level, which the service says (`no_level`).
 * - Audio is in memory while it passes. What the part does not take in time is dropped, not kept.
 */

/** How often the call's tracks are looked at, and whether hearing is still needed, in milliseconds. */
const FOLLOW_MS = 1000;
/** How long the recognition part may take to say how it hears before tracks are opened as Opus, in milliseconds. */
const FORMAT_WAIT_MS = 15_000;
/** How long an exit goes on without a renewal, in seconds: the media service ends it after that. */
const EXIT_LEASE_SECONDS = 10;
/** How much heard audio may wait for the recognition part before it is dropped: about 20 s of one track's frames. */
const HEARD_BACKLOG = 1000;

export interface HearingOptions {
  repository: RtcRepository;
  exits: CallExits;
  configuration: ConfigurationService;
  captions: Captions;
  /** The part that recognizes speech, where a module registered one. */
  part(): CallHearing | undefined;
  /** Whether the deployment has a media service to send microphones from. */
  mediaConfigured?(): Promise<boolean>;
  /** Told when a call's media may have changed, so that a track is followed at once. */
  onChange(listener: (workspace: string, call: string) => void): () => void;
  /** Tells signaling sessions of a call to read its latest state immediately. */
  poke?(workspace: string, call: string): void;
  /** Asks for the call's voice session when hearing starts. */
  wake?(workspace: string, call: string): Promise<void>;
  /** Ends the call's voice session if nothing needs it after hearing stops. */
  settle?(workspace: string, call: string): Promise<unknown>;
  log(error: unknown, message: string): void;
  now?: () => number;
}

interface Track {
  /** The track's id in the call: its producer's. */
  source: string;
  participant: string;
  format: VoiceFormat;
  /** Its id and number at the call voice service, and its exit. */
  trackId: string;
  number?: number;
  exit?: string;
  state: "opening" | "receiving" | "failed";
}

const idOf = (...parts: string[]) => createHash("sha256").update(parts.join("\n")).digest("base64url").slice(0, 32);

export function createHearing({ repository, exits, configuration, captions, part, mediaConfigured, onChange, poke, wake, settle, log, now = Date.now }: HearingOptions) {
  async function client(): Promise<CallVoiceClient | undefined> {
    const url = await configuration.value<string>("rtc.callVoiceUrl");
    const secret = await configuration.secret("rtc.callVoiceSecret");
    if (!url || !secret) return undefined;
    const timeoutMs = ((await configuration.value<number>("rtc.mediaTimeoutSeconds")) ?? 5) * 1000;
    return callVoiceClient({ url, secret, timeoutMs });
  }

  /** The agents of a call that hear the room now: listening rows of agents still in the call. */
  async function listeningAgents(store: RtcRepository, workspace: string, call: string) {
    const rows = await store.listening(workspace, call);
    if (!rows.length) return [];
    const agents = new Set((await store.callAgents(workspace, call)).filter((agent) => agent.leftAt === undefined).map((agent) => agent.participant));
    return rows.filter((row) => agents.has(row.participant));
  }
  /** Whether anything needs the call heard now: someone admitted reads captions, interprets speech, or an agent hears the room. */
  async function needed(store: RtcRepository, workspace: string, call: string) {
    const found = await store.call(workspace, call);
    if (!found || callOver(found.state)) return false;
    return (await listeningAgents(store, workspace, call)).length > 0
      || await captions.read(store, workspace, call)
      || await captions.interpreting(store, workspace, call);
  }

  /** The tracks that are heard: people's microphones in the call now, never any agent's track (AGH-026, AGH-027). */
  async function microphones(workspace: string, call: string, tracks: CallTrack[]) {
    const [participants, endpoints, callAgents] = await Promise.all([
      repository.participants(workspace, call),
      repository.endpoints(workspace, call),
      repository.callAgents(workspace, call),
    ]);
    const agentParticipants = new Set<string>([
      ...participants.filter((participant) => participant.kind === "agent").map((participant) => participant.id),
      ...callAgents.map((agent) => agent.participant),
    ]);
    const agentEndpoints = new Set<string>([
      ...endpoints.filter((endpoint) => endpoint.clientKind === "agent").map((endpoint) => endpoint.id),
      ...callAgents.map((agent) => agent.endpoint),
    ]);
    return tracks.filter((track) =>
      track.source === "microphone" && track.kind === "audio"
      && !agentParticipants.has(track.participant) && !agentEndpoints.has(track.endpoint),
    );
  }

  /** The kept live transcript source while an active hosting agent is taking notes (AGH-114). */
  async function keptSource(store: RtcRepository, workspace: string, call: string): Promise<LiveTranscriptSource | undefined> {
    const record = await store.call(workspace, call);
    if (!record || callOver(record.state)) return undefined;
    const rows = await store.listening(workspace, call);
    const noting = rows.find((row) => row.notes);
    if (!noting) return undefined;
    const agent = (await store.callAgents(workspace, call)).find((each) => each.participant === noting.participant && each.leftAt === undefined);
    if (!agent || agent.role !== "host") return undefined;
    return { call, origin: { type: record.originType, id: record.originId }, owner: agent.person, delegation: agent.delegation, startedAt: noting.since };
  }

  /**
   * Whether this deployment can hear a call at all (AGH-105): a call voice service is configured
   * (`rtc.callVoiceUrl` and `rtc.callVoiceSecret`), a recognition part is registered, and a media service is configured.
   */
  async function available(): Promise<Availability> {
    if (!await client()) return { state: "not_configured", reason: "This workspace has no call voice service, so nothing in a call can be heard. An administrator sets its address and secret." };
    if (!part()) return { state: "not_configured", reason: "Live captions and room hearing need the transcription module, which this workspace does not run." };
    if (mediaConfigured && !await mediaConfigured()) return { state: "not_configured", reason: "This workspace has no media service, so a call has no audio to hear." };
    return { state: "ready" };
  }

  /**
   * Whether a call that is not heard may begin to be heard now, for this caller: refused with the reason where it
   * cannot, never thinned out (AGH-105, AGH-304). There must be a call voice service, a recognition part and a media
   * service, room at the service for the call's microphones, and room at the speech model's connection.
   */
  async function admit(context: ExecutionContext, call: string) {
    const voice = await client();
    if (!voice) throw new WorkspaceError("not_configured", "This workspace has no call voice service, so nothing in a call can be heard. An administrator sets its address and secret.");
    const recognition = part();
    if (!recognition) throw new WorkspaceError("not_configured", "Live captions and room hearing need the transcription module, which this workspace does not run.");
    const media = await exits.tracks(context.workspace, call);
    if (!media) throw new WorkspaceError("not_configured", "This workspace has no media service, so a call has no audio to hear.");
    if (media.over) throw new WorkspaceError("not_found", "This call is over.");
    if (media.encryption === "end-to-end") throw new WorkspaceError("forbidden", "This call is encrypted end to end: no server can hear it.");
    const count = (await microphones(context.workspace, call, media.tracks)).length;
    let node: CallVoiceNode;
    try { node = await voice.call("node.describe", {}); } catch { throw new WorkspaceError("unavailable", "The call voice service cannot be reached right now."); }
    if (node.capacity.tracks - node.tracks < count || node.capacity.sessions <= node.sessions) {
      throw new WorkspaceError("unavailable", `The call voice service has no room to hear this call's ${count} microphones now. Nothing was turned on.`);
    }
    const ready = await recognition.ready(context, count);
    if (!ready.ready) throw new WorkspaceError("unavailable", ready.reason);
  }

  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });

  /**
   * What the holding of a call's voice session carries: the call heard while anything needs it, and nothing else.
   * Runs until `signal` aborts, starting hearing when it becomes needed and ending it when it no longer is.
   */
  async function carry({ workspace, call, fence, signal }: { workspace: string; call: string; fence: number; signal: AbortSignal }) {
    while (!signal.aborted) {
      if (await needed(repository, workspace, call).catch((error) => { log(error, "Reading whether a call is heard failed"); return false; })) {
        const ending = new AbortController();
        const watching = (async () => {
          while (!signal.aborted && !ending.signal.aborted) {
            await pause(FOLLOW_MS, AbortSignal.any([signal, ending.signal]));
            if (!signal.aborted && !ending.signal.aborted && !await needed(repository, workspace, call).catch(() => true)) ending.abort("not_needed");
          }
        })();
        try { await hear(workspace, call, fence, AbortSignal.any([signal, ending.signal])); }
        catch (error) { if (!signal.aborted && !ending.signal.aborted) log(error, "Hearing a call failed; it is tried again"); }
        finally { ending.abort("ended"); await watching; }
      }
      await pause(FOLLOW_MS, signal);
    }
  }

  /** One time of hearing a call at one media epoch, until `signal` aborts, the call's media is placed again or the stream ends. */
  async function hear(workspace: string, call: string, fence: number, signal: AbortSignal) {
    const recognition = part(), voice = await client();
    const record = await repository.call(workspace, call);
    if (!recognition || !voice || !record || callOver(record.state)) return;
    const media = await exits.tracks(workspace, call);
    if (!media || media.over || !media.ready || media.encryption !== "transport") return;
    const epoch = media.mediaEpoch;
    const sessionId = idOf("call-voice", workspace, call, String(epoch));
    // A fresh endpoint for this time's exits: those of a time before, in a process that died, end with their lease.
    const endpoint = `voice:${randomUUID()}`;
    const allowed = async (ip: string) => exitAddressAllowed(ip, await configuration.value<string[]>("rtc.callVoiceAddresses") ?? []);
    const secret = await configuration.secret("rtc.callVoiceSecret") ?? "";
    const srtpFor = (operation: string): MediaSrtpParameters =>
      ({ cryptoSuite: "AES_CM_128_HMAC_SHA1_80", keyBase64: createHmac("sha256", secret).update("open-workspace-call-voice-srtp\n" + operation).digest().subarray(0, 30).toString("base64") });

    // What was heard before, in a process that died or a time that ended, is not taken up again: the session starts anew.
    await voice.call("session.close", { sessionId }).catch(() => undefined);
    await voice.call("session.open", { operationId: sessionId, sessionId, workspace, callId: call, epoch });
    const node = await voice.call("node.describe", {});
    // This time of hearing ends when the caller's signal aborts, the stream ends or the call's media is placed again.
    const done = new AbortController();
    const outer = signal;
    signal = AbortSignal.any([outer, done.signal]);
    const stream = await voice.stream(sessionId, fence, signal);
    const tracks = new Map<string, Track>();
    const byNumber = new Map<number, Track>();
    let format: VoiceFormat = "opus";
    // No track is opened before the part said how it hears, or a moment passed: a track opened as Opus and opened
    // again as PCM would lose what was said in between.
    let chosen!: () => void;
    const formatChosen = new Promise<void>((resolve) => { chosen = resolve; setTimeout(resolve, FORMAT_WAIT_MS).unref(); });

    // What is heard, for the one part that recognizes it, dropped past its backlog rather than kept.
    const backlog: Heard[] = [];
    let wake: (() => void) | undefined;
    let dropped = 0;
    const give = (heard: Heard) => {
      if (backlog.length >= HEARD_BACKLOG) { dropped++; return; }
      backlog.push(heard);
      wake?.();
    };
    signal.addEventListener("abort", () => wake?.(), { once: true });

    async function open(source: CallTrack, as: VoiceFormat) {
      // Defense-in-depth (AGH-026, AGH-027): never open an exit or feed an agent's track into hearing/transcription.
      const [participant, sourceEndpoint] = await Promise.all([
        repository.participant(workspace, source.participant),
        repository.endpoint(workspace, source.endpoint),
      ]);
      if (participant?.kind === "agent" || sourceEndpoint?.clientKind === "agent") return;
      const trackId = idOf("track", source.id, as);
      const track: Track = { source: source.id, participant: source.participant, format: as, trackId, state: "opening" };
      tracks.set(source.id, track);
      try {
        const added = await voice!.call("track.add", { operationId: trackId, sessionId, trackId, participant: source.participant, format: as });
        track.number = added.track;
        byNumber.set(added.track, track);
        if (!await allowed(added.target.ip)) {
          track.state = "failed";
          return log(undefined, "The call voice service asked for a track at an address this deployment does not allow; nothing was sent there.");
        }
        const srtp = loopbackAddress(added.target.ip) ? undefined : srtpFor(`${endpoint}\n${trackId}`);
        const exit = await exits.open(workspace, call, { recorder: endpoint, track: source.id, mediaEpoch: epoch, operationId: idOf("exit", endpoint, trackId), target: added.target, ...(srtp ? { srtp } : {}) });
        track.exit = exit.exit;
        if (srtp && !exit.sendSrtp) {
          track.state = "failed";
          return log(undefined, "The media service did not give its SRTP sender parameters for a heard track.");
        }
        await voice!.call("track.start", { sessionId, trackId, rtpParameters: exit.rtpParameters, ...(exit.sendSrtp ? { srtp: exit.sendSrtp } : {}) });
        // Media flows only now, once the service listens, so that a word's beginning is not lost.
        await exits.resume(workspace, call, endpoint, epoch, exit.exit);
        track.state = "receiving";
        give({ type: "track", participant: source.participant, track: source.id, open: true });
      } catch (error) {
        track.state = "failed";
        if (!(isWorkspaceError(error) && error.code === "not_found")) log(error, "Sending a microphone to the call voice service failed; it is tried again");
        tracks.delete(source.id);
      }
    }
    async function close(track: Track, reason: string) {
      tracks.delete(track.source);
      if (track.number !== undefined) byNumber.delete(track.number);
      if (track.exit) await exits.close(workspace, call, endpoint, epoch, track.exit).catch(() => undefined);
      await voice!.call("track.stop", { sessionId, trackId: track.trackId, reason }).catch(() => undefined);
      give({ type: "track", participant: track.participant, track: track.source, open: false });
    }

    /** Brings the heard tracks in line with the call's microphones. Answers false once the call's media was placed again. */
    let following: Promise<boolean> | undefined;
    async function follow(): Promise<boolean> {
      const now = await exits.tracks(workspace, call);
      if (!now || now.over || now.mediaEpoch !== epoch) return false;
      const wanted = new Map((await microphones(workspace, call, now.tracks)).map((track) => [track.id, track]));
      for (const track of [...tracks.values()]) if (!wanted.has(track.source)) await close(track, "unpublished");
      for (const [id, source] of wanted) {
        const known = tracks.get(id);
        if (known && known.format === format && known.state !== "failed") continue;
        if (known) await close(known, "format");
        if (signal.aborted) break;
        await open(source, format);
      }
      await exits.renew(workspace, call, endpoint, epoch, EXIT_LEASE_SECONDS).catch((error) => log(error, "Renewing heard tracks' exits failed"));
      return true;
    }
    const followOnce = () => following ??= follow().finally(() => { following = undefined; });

    let currentKept = await keptSource(repository, workspace, call);
    const session: CallHearingSession = {
      workspace, call: callView(record), fence, signal,
      timed() {},
      async hearIn(next) {
        if (!node.hears.includes(next)) throw new WorkspaceError("unsupported", "The call voice service hears tracks as Opus only: it has no codec.");
        const changed = next !== format;
        format = next;
        chosen();
        if (changed && !signal.aborted) {
          if (following) await following.catch(() => undefined);
          if (!signal.aborted) await followOnce();
        }
      },
      async *heard() {
        while (!signal.aborted) {
          const next = backlog.shift();
          if (next) { yield next; continue; }
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
        }
      },
      async caption(caption: Caption) {
        currentKept = await keptSource(repository, workspace, call).catch(() => undefined);
        await captions.publish(workspace, call, fence, caption);
      },
      kept: () => currentKept,
    };

    let followsChanges = false;
    const stopFollowing = onChange((changedWorkspace, changedCall) => { if (followsChanges && changedWorkspace === workspace && changedCall === call) void followOnce().catch(() => false); });
    const running = (async () => {
      while (!signal.aborted) {
        try { await recognition.run(session); }
        catch (error) { if (!signal.aborted) log(error, "Recognizing a call's speech failed; it is started again"); }
        await pause(FOLLOW_MS, signal);
      }
    })();
    const listening = (async () => {
      for await (const item of stream.items()) {
        if (item.type === "closed") return item.reason;
        if (item.type === "frame") {
          const track = byNumber.get(item.frame.stream);
          if (!track) continue;
          const { frame } = item;
          give({ type: "audio", participant: track.participant, track: track.source, format: frame.format, payload: frame.payload, timestamp: frame.timestamp,
            ...(frame.level === undefined ? {} : { level: frame.level }), voice: frame.voice });
          continue;
        }
        const { message } = item;
        if (message.type === "voice") {
          const track = byNumber.get(message.track);
          if (track) give({ type: "voice", participant: track.participant, track: track.source, speaking: message.speaking, at: message.atMs });
        } else if (message.type === "track.closed") {
          const track = byNumber.get(message.track);
          if (!track) continue;
          // A sender that writes no level is heard as PCM, which the service measures (the design's note for MA2).
          if (message.reason === "no_level" && track.format === "opus" && node.hears.includes("pcm16")) {
            await close(track, "no_level");
            const media = await exits.tracks(workspace, call);
            const source = media?.tracks.find((each) => each.id === track.source);
            if (source && !signal.aborted) await open(source, "pcm16");
          } else {
            track.state = "failed";
            give({ type: "track", participant: track.participant, track: track.source, open: false });
          }
        }
      }
      return "ended";
    })();

    try {
      await Promise.race([formatChosen, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      followsChanges = true;
      while (!outer.aborted && stream.open) {
        if (!await followOnce().catch((error) => { log(error, "Following a call's microphones failed"); return true; })) break;
        await pause(FOLLOW_MS, signal);
      }
    } finally {
      done.abort("ended");
      stopFollowing();
      stream.close("ended");
      const reason = await listening;
      if (dropped) log(undefined, `${dropped} pieces of heard audio were dropped: the recognition part did not keep up (${reason}).`);
      // Nothing more is sent anywhere: the exits close, and the service's session with its ports.
      await Promise.all([...tracks.values()].map((track) => track.exit ? exits.close(workspace, call, endpoint, epoch, track.exit).catch(() => undefined) : undefined));
      tracks.clear();
      await voice.call("session.close", { sessionId }).catch((error) => { if (!(error instanceof CallVoiceError)) throw error; });
      wake?.();
      await running;
    }
  }

  /** Turns an appointed agent's room hearing on or off, notifying every participant in the call (AGH-110, AGH-111). */
  async function setListening(context: ExecutionContext, call: string, delegation: string, on: boolean, notes?: boolean, options?: { allowGuests?: boolean }): Promise<ListeningState[]> {
    const checkGuests = async (store: RtcRepository) => {
      if (options?.allowGuests !== false) return;
      const participants = await store.participants(context.workspace, call);
      if (participants.some((each) => each.admission === "admitted" && each.kind !== "agent" && each.role === "guest")) {
        throw new WorkspaceError("forbidden", "Your organization does not let agents hear a meeting while a guest is present.");
      }
    };
    if (on) {
      const alreadyHeard = await repository.atomically(async (store) => {
        const found = await store.call(context.workspace, call);
        if (!found || callOver(found.state)) throw new WorkspaceError("conflict", "This call has ended.");
        const agent = await store.callAgent(context.workspace, call, delegation);
        if (!agent || agent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
        await checkGuests(store);
        return needed(store, context.workspace, call);
      });
      if (!alreadyHeard) await admit(context, call);
    }
    const list = await repository.atomically(async (store) => {
      const found = await store.call(context.workspace, call);
      if (!found) throw new WorkspaceError("not_found", "This call is unavailable to you.");
      if (on && callOver(found.state)) throw new WorkspaceError("conflict", "This call has ended.");
      const agent = await store.callAgent(context.workspace, call, delegation);
      if (!agent || agent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
      if (on) {
        await checkGuests(store);
        const existing = (await store.listening(context.workspace, call)).find((row) => row.participant === agent.participant);
        const takingNotes = agent.role === "host" && Boolean(notes);
        await store.putListening({
          workspace: context.workspace, call, participant: agent.participant, delegation,
          by: existing?.by ?? (agent.role === "attendee" ? agent.person : context.actor.id),
          // Do not carry a listening-only interval into the retained transcript.
          since: existing && existing.notes === takingNotes ? existing.since : now(),
          notes: takingNotes,
        });
        if (agent.state === "idle" && !agent.held) {
          await store.putCallAgent({ ...agent, state: "listening", revision: agent.revision + 1 });
        }
      } else {
        await store.removeListening(context.workspace, call, agent.participant);
        if (agent.state === "listening") {
          await store.putCallAgent({ ...agent, state: "idle", revision: agent.revision + 1 });
        }
      }
      if (!callOver(found.state)) await store.putCall({ ...found, revision: found.revision + 1 });
      return callOver(found.state) ? [] : listeningViews(store, context.workspace, call);
    });
    if (on) await wake?.(context.workspace, call);
    else await settle?.(context.workspace, call);
    poke?.(context.workspace, call);
    return list;
  }

  /** Drops queued voice audio at the call voice service immediately from the calling process (AGH-302). */
  async function clearVoice(workspace: string, call: string, hold?: boolean): Promise<{ utterance?: string; playedMs: number }> {
    const voice = await client();
    if (!voice) return { playedMs: 0 };
    const record = await repository.call(workspace, call);
    if (!record) return { playedMs: 0 };
    const sessionId = idOf("call-voice", workspace, call, String(record.mediaEpoch));
    try {
      const result = await voice.call("voice.clear", { sessionId, ...(hold !== undefined ? { hold } : {}) });
      return { ...(result.utterance !== undefined ? { utterance: String(result.utterance) } : {}), playedMs: result.playedMs };
    } catch (error) {
      if (error instanceof CallVoiceError && error.code === "not_found") return { playedMs: 0 };
      throw error;
    }
  }

  return { available, needed, admit, carry, listeningAgents, keptSource, setListening, clearVoice };
}
export type Hearing = ReturnType<typeof createHearing>;
