import { createHash, createHmac, randomUUID } from "node:crypto";
import { CALL_RESOURCE, callOver, type ListeningState, type ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS, type AgentBlock, type AgentState, type CallAgentFloor, type CallAgentStage, type Caption } from "@open-workspace/core/call-agent";
import { VOICE_PCM, opusPacketMs, type CallVoiceNode, type VoiceFormat } from "@open-workspace/core/call-voice-service";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { exitAddressAllowed, loopbackAddress, type MediaSrtpParameters } from "@open-workspace/core/media-service";
import { withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { Bus } from "@open-workspace/server-core/bus";
import type { CallCaptionTranslator, CallAgentLoop, CallAgentSession, CallHearing, CallHearingSession, Heard, Spoken } from "@open-workspace/server-core/call-agents";
import type { CallExits, CallTrack } from "@open-workspace/server-core/call-exits";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { callView, listeningViews, participantView } from "./call-service.ts";
import { CallVoiceError, callVoiceClient, type CallVoiceClient, type VoiceStream } from "./call-voice-client.ts";
import type { Captions } from "./captions.ts";
import type { Hearing } from "./hearing.ts";
import type { CallMedia } from "./media.ts";
import type { CallAgentRecord, RtcRepository, VoiceUtteranceRecord } from "./repository.ts";
import { voiceSessionKey } from "./voice-session.ts";

/*
 * Speaking and hearing inside a call's held voice session (MA2, MA3; requirements-agent-host, AGH-110 to AGH-125,
 * AGH-300 to AGH-304; docs/design/agent-host.md, sections 2, 4, 7 and 8).
 *
 * - One call voice session and one fenced stream per call carry both hearing (human microphones through exits to the
 *   recognition part) and speaking (agent utterances through a media entry to the call). Nothing is heard while nobody
 *   needs it (AGH-111): when an agent is in the call with listening off and no caption readers, zero exits open.
 * - Barge-in (AGH-122, AGH-301): while an agent speaks, human voice lasting at least `copilot.callBargeInMs` (default
 *   200 ms) clears the stream immediately and interrupts the active utterance. Shorter noises cancel the timer and do
 *   not interrupt speech.
 * - Hold and stop (AGH-004, AGH-175, AGH-302): `clear` cancels local playback immediately and sends `voice.clear` to
 *   the call voice service directly from the calling process, without waiting for any worker.
 * - Cross-machine handoff (Migration 334): when `say` runs on a process that does not hold the call's voice session,
 *   the utterance is queued in `rtc_voice_utterances` and signalled over the bus; the holder clears the audio column
 *   immediately on claim and streams it into the call. On the holder itself, audio stays strictly in memory.
 */

const FOLLOW_MS = 1000;
const FORMAT_WAIT_MS = 15_000;
const EXIT_LEASE_SECONDS = 10;
const HEARD_BACKLOG = 1000;
const LOOP_BACKLOG = 256;
const AGENT_REQUEST_MS = 1000;
const MAX_HANDOFF_BYTES = 20 * 1024 * 1024;
const HANDOFF_POLL_MS = 50;
const HANDOFF_TIMEOUT_MS = 60_000;
const CLEAR_WAIT_MS = 250;

export const UTTERANCES_CHANNEL = "rtc.utterances";

const idOf = (...parts: string[]) => createHash("sha256").update(parts.join("\n")).digest("base64url").slice(0, 32);
const oggMagic = (bytes: Uint8Array) => bytes.byteLength >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
const startsAscii = (bytes: Uint8Array, text: string) => {
  if (bytes.byteLength < text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[i] !== text.charCodeAt(i)) return false;
  return true;
};

/**
 * Maximum buffered bytes awaiting a complete Ogg page (a single Ogg page is at most 65,307 bytes) and
 * maximum assembled Ogg packet bytes across continued segments before failing closed on malformed streams.
 */
export const MAX_OGG_BUFFER_BYTES = 512 * 1024;
export const MAX_OGG_PACKET_BYTES = 64 * 1024;

/**
 * Yields raw Opus packets incrementally from either an Ogg Opus container stream (skipping OpusHead/OpusTags headers)
 * or raw Opus packets (for tests that supply packets directly).
 */
export async function* oggOpusPackets(chunks: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let mode: "detect" | "ogg" | "raw" = "detect";
  let buf: Uint8Array = new Uint8Array(0);
  let packetParts: Uint8Array[] = [];
  let packetBytes = 0;
  const concat = (a: Uint8Array, b: Uint8Array) => {
    if (!a.byteLength) return b;
    if (!b.byteLength) return a;
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(a, 0);
    out.set(b, a.byteLength);
    return out;
  };
  const joinParts = (parts: Uint8Array[]) => {
    if (parts.length === 1) return parts[0];
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
    return out;
  };
  for await (const chunk of chunks) {
    if (!chunk.byteLength) continue;
    if (mode === "raw") { yield chunk; continue; }
    if (buf.byteLength + chunk.byteLength > MAX_OGG_BUFFER_BYTES) {
      throw new WorkspaceError("invalid_input", "Ogg Opus audio stream exceeded the page buffer limit.");
    }
    buf = concat(buf, chunk);
    if (mode === "detect") {
      if (buf.byteLength < 4) continue;
      if (!oggMagic(buf)) { mode = "raw"; const first = buf; buf = new Uint8Array(0); yield first; continue; }
      mode = "ogg";
    }
    while (buf.byteLength >= 27) {
      if (!oggMagic(buf)) { buf = new Uint8Array(0); break; }
      const segments = buf[26];
      const headerLen = 27 + segments;
      if (buf.byteLength < headerLen) break;
      let bodyLen = 0;
      for (let i = 0; i < segments; i++) bodyLen += buf[27 + i];
      if (buf.byteLength < headerLen + bodyLen) break;
      let offset = headerLen;
      for (let i = 0; i < segments; i++) {
        const len = buf[27 + i];
        if (len > 0) {
          packetBytes += len;
          if (packetBytes > MAX_OGG_PACKET_BYTES) {
            throw new WorkspaceError("invalid_input", "Ogg Opus packet exceeded the maximum packet size.");
          }
          packetParts.push(buf.subarray(offset, offset + len));
        }
        offset += len;
        if (len < 255) {
          if (packetParts.length) {
            const packet = joinParts(packetParts);
            packetParts = [];
            packetBytes = 0;
            if (packet.byteLength && !startsAscii(packet, "OpusHead") && !startsAscii(packet, "OpusTags")) yield packet;
          }
        }
      }
      buf = buf.subarray(headerLen + bodyLen);
    }
  }
  if (mode === "detect" && buf.byteLength) yield buf;
}

/** Yields 20 ms mono 16-bit PCM frames at `sampleRate` Hz, padding the final partial frame with silence. */
async function* pcmFrames(chunks: AsyncIterable<Uint8Array>, sampleRate: number): AsyncIterable<Uint8Array> {
  const frameBytes = Math.round((sampleRate / 50) * 2);
  let pending: Uint8Array = new Uint8Array(0);
  for await (const chunk of chunks) {
    if (!chunk.byteLength) continue;
    const combined = new Uint8Array(pending.byteLength + chunk.byteLength);
    combined.set(pending, 0);
    combined.set(chunk, pending.byteLength);
    let offset = 0;
    while (offset + frameBytes <= combined.byteLength) {
      yield combined.subarray(offset, offset + frameBytes);
      offset += frameBytes;
    }
    pending = combined.subarray(offset);
  }
  if (pending.byteLength >= 2) {
    const padded = new Uint8Array(frameBytes);
    const even = pending.byteLength - (pending.byteLength % 2);
    padded.set(pending.subarray(0, even), 0);
    yield padded;
  }
}

/** Simple bounded async queue for fan-out streams into `CallAgentSession` (`captions`, `voices`, `spoken`). */
function queueOf<T>(signal: AbortSignal, max = LOOP_BACKLOG) {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  signal.addEventListener("abort", () => wake?.(), { once: true });
  return {
    push(item: T) {
      if (signal.aborted) return;
      if (items.length >= max) items.shift();
      items.push(item);
      wake?.();
    },
    async *iterate(): AsyncIterable<T> {
      while (!signal.aborted) {
        const next = items.shift();
        if (next !== undefined) { yield next; continue; }
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    },
  };
}

interface Track {
  source: string;
  participant: string;
  format: VoiceFormat;
  trackId: string;
  number?: number;
  exit?: string;
  state: "opening" | "receiving" | "failed";
}

interface ActiveSpeech {
  id: string;
  num: number;
  delegation: string;
  participant: string;
  role: CallAgentRecord["role"];
  abort: AbortController;
  interrupted?: Spoken["interrupted"];
  playbackComplete?: boolean;
  bargeDelay?: number;
  bargeDetectedAt?: number;
  playedMs: number;
  done: Promise<number>;
  resolveDone(playedMs: number): void;
}

interface OpenedVoice {
  delegation: string;
  endpoint: string;
  participant: string;
  entryHandle: string;
  producerId: string;
}

interface Connection {
  epoch: number;
  sessionId: string;
  endpoint: string;
  voice: CallVoiceClient;
  node: CallVoiceNode;
  stream: VoiceStream;
  done: AbortController;
  listeningTask: Promise<string>;
  tracks: Map<string, Track>;
  byNumber: Map<number, Track>;
  openedVoice?: OpenedVoice;
  nextUtterance: number;
}

interface LoopHandle {
  delegation: string;
  participant: string;
  abort: AbortController;
  held: boolean;
  listening: boolean;
  liveVoice?: boolean;
  voiceLease?: AbortController;
  question?: { id: string; participant: string; pcm: Uint8Array; signal: AbortSignal };
  captions: ReturnType<typeof queueOf<Caption>>;
  voices: ReturnType<typeof queueOf<{ participant: string; speaking: boolean; at: number }>>;
  spoken: ReturnType<typeof queueOf<Spoken>>;
  done: Promise<void>;
}

export interface SayInput {
  id: string;
  format: VoiceFormat;
  sampleRate?: number;
  audio: AsyncIterable<Uint8Array>;
  cancelAudio?(): void;
  transcript?(): string;
  interrupt?: boolean;
  text?: string;
  language?: string;
  /** Time already spent waiting for the speech model's response before streaming began (AGH-300). */
  synthMs?: number;
}

export interface CallVoiceOptions {
  repository: RtcRepository;
  media: CallMedia;
  exits: CallExits;
  configuration: ConfigurationService;
  captions: Captions;
  hearing: Hearing;
  bus?: Pick<Bus, "publish" | "subscribe">;
  memberships?: Pick<Memberships, "of" | "people">;
  delegations(): Pick<AgentDelegations, "inForce" | "bind"> | undefined;
  parts(): { hearing?: CallHearing; loop?: CallAgentLoop; translator?: CallCaptionTranslator };
  callsAvailable(context: ExecutionContext): Promise<Availability>;
  setState(workspace: string, call: string, delegation: string, state: AgentState, detail?: { utterance?: string; blocked?: AgentBlock }): Promise<void>;
  wake(workspace: string, call: string): Promise<void>;
  emitStage(event: { call: string; utterance: string; stage: CallAgentStage; ms: number }): void;
  log(error: unknown, message: string): void;
  now?: () => number;
}

export function createCallVoice(options: CallVoiceOptions) {
  const { repository, media, exits, configuration, captions, hearing, bus, memberships, delegations, parts, callsAvailable, setState, wake, emitStage, log, now = Date.now } = options;

  async function voiceClient(): Promise<CallVoiceClient | undefined> {
    const url = await configuration.value<string>("rtc.callVoiceUrl");
    const secret = await configuration.secret("rtc.callVoiceSecret");
    if (!url || !secret) return undefined;
    const timeoutMs = ((await configuration.value<number>("rtc.mediaTimeoutSeconds")) ?? 5) * 1000;
    return callVoiceClient({ url, secret, timeoutMs });
  }

  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });

  /** Tracks that are heard: people's microphones only, never any agent's track or endpoint (AGH-026, AGH-027). */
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

  interface ActiveCall {
    play(delegation: string, utterance: SayInput): Promise<Spoken>;
    cancel(delegation: string, reason: "held" | "stopped" | "replaced"): { utterance?: string; playedMs: number };
    poke(): void;
    drainQueued(): void;
    isHostSpeaking(): boolean;
    hasHumanSpeaking(): boolean;
  }

  const activeCalls = new Map<string, ActiveCall>();

  // Cross-machine handoff and floor notifications wake the holding process immediately.
  const stopUtterances = bus?.subscribe(UTTERANCES_CHANNEL, (raw) => {
    let parsed: { workspace?: string; call?: string; cancel?: string; reason?: "held" | "stopped" | "replaced"; floor?: string };
    try { parsed = JSON.parse(raw) as { workspace?: string; call?: string; cancel?: string; reason?: "held" | "stopped" | "replaced"; floor?: string }; } catch { return; }
    if (typeof parsed.workspace !== "string" || typeof parsed.call !== "string") return;
    const local = activeCalls.get(voiceSessionKey(parsed.workspace, parsed.call));
    if (!local) return;
    if (typeof parsed.cancel === "string") {
      const reason = parsed.reason === "held" || parsed.reason === "replaced" ? parsed.reason : "stopped";
      local.cancel(parsed.cancel, reason);
    } else if (typeof parsed.floor === "string") {
      local.poke();
    } else {
      local.drainQueued();
    }
  });

  async function clearPersistedFloor(workspace: string, call: string, onlyDelegation?: string): Promise<string | undefined> {
    return repository.atomically(async (store) => {
      const session = await store.voiceSession(workspace, call);
      if (!session?.floorDelegation) return undefined;
      if (onlyDelegation !== undefined && session.floorDelegation !== onlyDelegation) return undefined;
      const prev = session.floorDelegation;
      await store.putVoiceSession({
        ...session,
        floorDelegation: undefined,
        floorGrantedBy: undefined,
        floorGrantedAt: undefined,
      });
      return prev;
    });
  }

  async function notifyFloorCancel(workspace: string, call: string, delegation: string, reason: "held" | "stopped" | "replaced") {
    const key = voiceSessionKey(workspace, call);
    const local = activeCalls.get(key);
    if (local) {
      local.cancel(delegation, reason);
    } else {
      // Stop remote playback immediately across split API + Worker processes.
      if (bus) await bus.publish(UTTERANCES_CHANNEL, JSON.stringify({ workspace, call, cancel: delegation, reason })).catch(() => false);
      await clear(workspace, call, delegation, reason === "held" ? true : undefined).catch(() => undefined);
    }
  }

  async function checkMaySpeak(workspace: string, call: string, delegation: string): Promise<{ agent: CallAgentRecord; allowAttendeeTurn: boolean }> {
    const c = await repository.call(workspace, call);
    if (!c || callOver(c.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const agent = await repository.callAgent(workspace, call, delegation);
    if (!agent || agent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (agent.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot speak.");
    const participant = await repository.participant(workspace, agent.participant);
    if (!participant || participant.admission !== "admitted") throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (participant.stopped.audio) throw new WorkspaceError("forbidden", "A host stopped this agent's audio.");
    if (agent.role === "host") return { agent, allowAttendeeTurn: false };
    const session = await repository.voiceSession(workspace, call);
    if (!session || session.floorDelegation !== delegation) {
      throw new WorkspaceError("forbidden", "Only the hosting agent speaks on its own; an attending agent may speak only when given the floor (AGH-025).");
    }
    const local = activeCalls.get(voiceSessionKey(workspace, call));
    if (local?.hasHumanSpeaking()) {
      throw new WorkspaceError("conflict", "A human participant is speaking; an attending agent waits its turn.");
    }
    if (local?.isHostSpeaking()) {
      throw new WorkspaceError("conflict", "The hosting agent is speaking right now; an attending agent waits its turn.");
    }
    return { agent, allowAttendeeTurn: true };
  }

  async function floor(workspace: string, call: string): Promise<CallAgentFloor | undefined> {
    const c = await repository.call(workspace, call);
    if (!c || callOver(c.state)) {
      await clearPersistedFloor(workspace, call).catch(() => undefined);
      return undefined;
    }
    const [session, allAgents] = await Promise.all([
      repository.voiceSession(workspace, call),
      repository.callAgents(workspace, call),
    ]);
    const activeAgents = allAgents.filter((a) => a.leftAt === undefined);
    if (session?.floorDelegation) {
      const holder = activeAgents.find((a) => a.delegation === session.floorDelegation && !a.held);
      if (holder) {
        return {
          delegation: holder.delegation,
          participant: holder.participant,
          role: holder.role === "host" ? "host" : "attending",
          ...(session.floorGrantedBy ? { grantedBy: session.floorGrantedBy } : {}),
        };
      }
      await clearPersistedFloor(workspace, call, session.floorDelegation).catch(() => undefined);
    }
    const host = activeAgents.find((a) => a.role === "host" && !a.held);
    if (host) return { delegation: host.delegation, participant: host.participant, role: "host" };
    return undefined;
  }

  async function grantFloor(workspace: string, call: string, delegation: string, grantedBy: string): Promise<CallAgentFloor> {
    const c = await repository.call(workspace, call);
    if (!c || callOver(c.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const agent = await repository.callAgent(workspace, call, delegation);
    if (!agent || agent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (agent.held) throw new WorkspaceError("conflict", "A host took over from this agent, so it cannot take the floor.");
    const participant = await repository.participant(workspace, agent.participant);
    if (!participant || participant.admission !== "admitted") throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (participant.stopped.audio) throw new WorkspaceError("forbidden", "A host stopped this agent's audio.");
    const key = voiceSessionKey(workspace, call);
    const local = activeCalls.get(key);
    if (agent.role === "host") {
      const prev = await clearPersistedFloor(workspace, call);
      if (prev && prev !== agent.delegation) await notifyFloorCancel(workspace, call, prev, "replaced");
      return { delegation: agent.delegation, participant: agent.participant, role: "host", grantedBy };
    }
    if (local?.hasHumanSpeaking()) {
      throw new WorkspaceError("conflict", "A human participant is speaking right now; wait for them to finish before giving the floor to an attending agent.");
    }
    if (local?.isHostSpeaking()) {
      throw new WorkspaceError("conflict", "The hosting agent is speaking right now; wait for it to finish before giving the floor to an attending agent.");
    }
    const at = now();
    const prev = await repository.atomically(async (store) => {
      const session = await store.voiceSession(workspace, call);
      const previous = session?.floorDelegation;
      const next = session
        ? { ...session, floorDelegation: agent.delegation, floorGrantedBy: grantedBy, floorGrantedAt: at }
        : { workspace, call, state: "waiting" as const, fence: 0, updatedAt: at, floorDelegation: agent.delegation, floorGrantedBy: grantedBy, floorGrantedAt: at };
      await store.putVoiceSession(next);
      return previous;
    });
    if (prev && prev !== delegation) await notifyFloorCancel(workspace, call, prev, "replaced");
    if (local) local.poke();
    else if (bus) await bus.publish(UTTERANCES_CHANNEL, JSON.stringify({ workspace, call, floor: agent.delegation })).catch(() => false);
    return { delegation: agent.delegation, participant: agent.participant, role: "attending", grantedBy };
  }

  async function releaseFloor(workspace: string, call: string, delegation?: string): Promise<CallAgentFloor | undefined> {
    const prev = await clearPersistedFloor(workspace, call, delegation);
    if (prev) await notifyFloorCancel(workspace, call, prev, "stopped");
    return floor(workspace, call);
  }

  /**
   * What the holding of a call's voice session carries: hearing when needed, speaking when asked, barge-in on human
   * voice, and the agent loop for active hosting agents.
   */
  async function carry({ workspace, call, fence, signal }: { workspace: string; call: string; fence: number; signal: AbortSignal }) {
    const key = voiceSessionKey(workspace, call);
    let connection: Connection | undefined;
    let openingConnection: Promise<Connection | undefined> | undefined;
    let voiceOpening: Promise<OpenedVoice> | undefined;
    let activeSpeech: ActiveSpeech | undefined;
    let bargeTimer: ReturnType<typeof setTimeout> | undefined;
    const speakingHumans = new Set<string>();
    const loops = new Map<string, LoopHandle>();

    // Hearing state attached to the shared connection while `hearing.needed` is true.
    let hearingAbort: AbortController | undefined;
    let hearingTask: Promise<void> | undefined;
    let hearFormat: VoiceFormat = "opus";
    let hearingFollowsChanges = false;
    let formatChosenResolve: (() => void) | undefined;
    let heardBacklog: Heard[] = [];
    let heardWake: (() => void) | undefined;
    let heardDropped = 0;

    const giveHeard = (heard: Heard) => {
      if (!hearingAbort || hearingAbort.signal.aborted) return;
      if (heardBacklog.length >= HEARD_BACKLOG) { heardDropped++; return; }
      heardBacklog.push(heard);
      heardWake?.();
    };

    const clearBargeTimer = () => {
      if (bargeTimer) { clearTimeout(bargeTimer); bargeTimer = undefined; }
    };

    async function bargeInMs() {
      const configured = await configuration.value<number>("copilot.callBargeInMs", placesOf(workspace));
      return typeof configured === "number" && configured >= 0 ? configured : CALL_AGENT_DEFAULTS.bargeInMs;
    }

    function armBargeIn(conn: Connection) {
      const speech = activeSpeech;
      if (!speech || speech.bargeDelay === undefined || bargeTimer || !speakingHumans.size || speech.abort.signal.aborted) return;
      // Measure from voice onset, including the interval that filters short noises.
      const detectedAt = performance.now();
      const trigger = () => {
        bargeTimer = undefined;
        if (!speakingHumans.size || activeSpeech !== speech || speech.abort.signal.aborted) return;
        speech.bargeDetectedAt = detectedAt;
        speech.interrupted = "voice";
        if (speech.role === "attendee") {
          void clearPersistedFloor(workspace, call, speech.delegation).catch(() => undefined);
        }
        if (conn.stream.open) conn.stream.send({ type: "clear" });
        speech.abort.abort("voice");
      };
      if (speech.bargeDelay <= 0) trigger();
      else {
        bargeTimer = setTimeout(trigger, speech.bargeDelay);
        bargeTimer.unref?.();
      }
    }

    function cancelLocal(delegation: string, reason: "held" | "stopped" | "replaced"): { utterance?: string; playedMs: number } {
      if (!activeSpeech || activeSpeech.delegation !== delegation) return { playedMs: 0 };
      const current = activeSpeech;
      clearBargeTimer();
      current.interrupted ??= reason;
      if (connection?.stream.open) connection.stream.send({ type: "clear" });
      current.abort.abort(reason);
      return { utterance: current.id, playedMs: current.playedMs };
    }

    async function closeConnection(reason: string) {
      const conn = connection;
      connection = undefined;
      voiceOpening = undefined;
      if (!conn) return;
      clearBargeTimer();
      speakingHumans.clear();
      if (activeSpeech) {
        activeSpeech.interrupted ??= "stopped";
        activeSpeech.abort.abort(reason);
      }
      conn.done.abort(reason);
      conn.stream.close(reason);
      await conn.listeningTask.catch(() => "ended");
      await Promise.all([...conn.tracks.values()].map((track) => track.exit ? exits.close(workspace, call, conn.endpoint, conn.epoch, track.exit).catch(() => undefined) : undefined));
      conn.tracks.clear();
      conn.byNumber.clear();
      if (conn.openedVoice) {
        const opened = conn.openedVoice;
        conn.openedVoice = undefined;
        await media.closeEntry(workspace, call, opened.endpoint, conn.epoch, opened.entryHandle, opened.producerId).catch(() => undefined);
      }
      await conn.voice.call("session.close", { sessionId: conn.sessionId }).catch((error) => {
        if (!(error instanceof CallVoiceError)) log(error, "Closing a call voice session failed");
      });
    }

    async function openConnectionOnce(ensureRoom: boolean): Promise<Connection | undefined> {
      const voice = await voiceClient();
      const record = await repository.call(workspace, call);
      if (!voice || !record || callOver(record.state) || signal.aborted) return undefined;
      let epoch: number | undefined;
      if (ensureRoom) {
        epoch = await media.ensureRoom(workspace, call);
      } else {
        const tracks = await exits.tracks(workspace, call);
        if (!tracks || tracks.over || !tracks.ready || tracks.encryption !== "transport") return undefined;
        epoch = tracks.mediaEpoch;
      }
      if (epoch === undefined || signal.aborted) return undefined;
      if (connection && connection.stream.open && connection.epoch === epoch) return connection;
      if (connection) await closeConnection("epoch_changed");

      const sessionId = idOf("call-voice", workspace, call, String(epoch));
      const endpoint = `voice:${randomUUID()}`;
      await voice.call("session.close", { sessionId }).catch(() => undefined);
      await voice.call("session.open", { operationId: sessionId, sessionId, workspace, callId: call, epoch });
      const node = await voice.call("node.describe", {});
      const done = new AbortController();
      const connSignal = AbortSignal.any([signal, done.signal]);
      const stream = await voice.stream(sessionId, fence, connSignal);
      const tracks = new Map<string, Track>();
      const byNumber = new Map<number, Track>();

      const conn: Connection = {
        epoch, sessionId, endpoint, voice, node, stream, done, tracks, byNumber, nextUtterance: 0,
        listeningTask: Promise.resolve("init"),
      };

      conn.listeningTask = (async () => {
        for await (const item of stream.items()) {
          if (item.type === "closed") {
            if (connection === conn && activeSpeech && !activeSpeech.playbackComplete) {
              activeSpeech.interrupted ??= "stopped";
              activeSpeech.abort.abort("disconnected");
              activeSpeech.resolveDone(activeSpeech.playedMs);
            }
            return item.reason;
          }
          if (item.type === "frame") {
            const track = byNumber.get(item.frame.stream);
            if (!track) continue;
            const { frame } = item;
            giveHeard({
              type: "audio", participant: track.participant, track: track.source, format: frame.format,
              payload: frame.payload, timestamp: frame.timestamp,
              ...(frame.level === undefined ? {} : { level: frame.level }), voice: frame.voice,
            });
            continue;
          }
          const { message } = item;
          if (message.type === "voice") {
            const track = byNumber.get(message.track);
            if (!track) continue;
            giveHeard({ type: "voice", participant: track.participant, track: track.source, speaking: message.speaking, at: message.atMs });
            // Forward human voice activity to listening agent loops (AGH-123).
            for (const handle of loops.values()) {
              if (handle.listening) handle.voices.push({ participant: track.participant, speaking: message.speaking, at: message.atMs });
            }
            // Barge-in (AGH-122, AGH-301): stop speech if human voice persists for `bargeInMs`.
            if (message.speaking) {
              speakingHumans.add(track.source);
              armBargeIn(conn);
            } else {
              speakingHumans.delete(track.source);
              if (speakingHumans.size === 0) clearBargeTimer();
            }
          } else if (message.type === "played") {
            if (activeSpeech && activeSpeech.num === message.utterance) {
              activeSpeech.playedMs = message.playedMs;
              if (message.done) activeSpeech.playbackComplete = true;
              if (message.done || activeSpeech.abort.signal.aborted) {
                if (activeSpeech.bargeDetectedAt !== undefined) {
                  emitStage({ call, utterance: activeSpeech.id, stage: "barge", ms: Math.max(0, performance.now() - activeSpeech.bargeDetectedAt) });
                  activeSpeech.bargeDetectedAt = undefined;
                }
                activeSpeech.resolveDone(message.playedMs);
              }
            }
          } else if (message.type === "track.closed") {
            const track = byNumber.get(message.track);
            if (!track) continue;
            if (message.reason === "no_level" && track.format === "opus" && node.hears.includes("pcm16")) {
              await closeTrack(conn, track, "no_level");
              const currentMedia = await exits.tracks(workspace, call);
              const source = currentMedia?.tracks.find((each) => each.id === track.source);
              if (source && !connSignal.aborted) await openTrack(conn, source, "pcm16");
            } else {
              track.state = "failed";
              giveHeard({ type: "track", participant: track.participant, track: track.source, open: false });
            }
          }
        }
        return "ended";
      })();

      connection = conn;
      return conn;
    }

    async function ensureConnection(ensureRoom: boolean): Promise<Connection | undefined> {
      if (connection && connection.stream.open) {
        const currentCall = await repository.call(workspace, call);
        if (currentCall && !callOver(currentCall.state) && currentCall.mediaEpoch === connection.epoch) return connection;
      }
      openingConnection ??= openConnectionOnce(ensureRoom).finally(() => { openingConnection = undefined; });
      return openingConnection;
    }

    const allowedAddress = async (ip: string) => exitAddressAllowed(ip, await configuration.value<string[]>("rtc.callVoiceAddresses") ?? []);
    const srtpFor = async (operation: string): Promise<MediaSrtpParameters> => {
      const secret = await configuration.secret("rtc.callVoiceSecret") ?? "";
      return { cryptoSuite: "AES_CM_128_HMAC_SHA1_80", keyBase64: createHmac("sha256", secret).update("open-workspace-call-voice-srtp\n" + operation).digest().subarray(0, 30).toString("base64") };
    };

    async function openTrack(conn: Connection, source: CallTrack, as: VoiceFormat) {
      // Defense-in-depth (AGH-026, AGH-027): refuse feeding any agent's audio track into the call hearing/transcription loop.
      const [participant, endpoint] = await Promise.all([
        repository.participant(workspace, source.participant),
        repository.endpoint(workspace, source.endpoint),
      ]);
      if (participant?.kind === "agent" || endpoint?.clientKind === "agent") return;
      const trackId = idOf("track", source.id, as);
      const track: Track = { source: source.id, participant: source.participant, format: as, trackId, state: "opening" };
      conn.tracks.set(source.id, track);
      try {
        const added = await conn.voice.call("track.add", { operationId: trackId, sessionId: conn.sessionId, trackId, participant: source.participant, format: as });
        track.number = added.track;
        conn.byNumber.set(added.track, track);
        if (!await allowedAddress(added.target.ip)) {
          track.state = "failed";
          return log(undefined, "The call voice service asked for a track at an address this deployment does not allow; nothing was sent there.");
        }
        const srtp = loopbackAddress(added.target.ip) ? undefined : await srtpFor(`${conn.endpoint}\n${trackId}`);
        const exit = await exits.open(workspace, call, {
          recorder: conn.endpoint, track: source.id, mediaEpoch: conn.epoch, operationId: idOf("exit", conn.endpoint, trackId),
          target: added.target, ...(srtp ? { srtp } : {}),
        });
        track.exit = exit.exit;
        if (srtp && !exit.sendSrtp) {
          track.state = "failed";
          return log(undefined, "The media service did not give its SRTP sender parameters for a heard track.");
        }
        await conn.voice.call("track.start", { sessionId: conn.sessionId, trackId, rtpParameters: exit.rtpParameters, ...(exit.sendSrtp ? { srtp: exit.sendSrtp } : {}) });
        await exits.resume(workspace, call, conn.endpoint, conn.epoch, exit.exit);
        track.state = "receiving";
        giveHeard({ type: "track", participant: source.participant, track: source.id, open: true });
      } catch (error) {
        track.state = "failed";
        if (!(isWorkspaceError(error) && error.code === "not_found")) log(error, "Sending a microphone to the call voice service failed; it is tried again");
        conn.tracks.delete(source.id);
      }
    }

    async function closeTrack(conn: Connection, track: Track, reason: string) {
      conn.tracks.delete(track.source);
      if (track.number !== undefined) conn.byNumber.delete(track.number);
      speakingHumans.delete(track.source);
      if (speakingHumans.size === 0) clearBargeTimer();
      if (track.exit) await exits.close(workspace, call, conn.endpoint, conn.epoch, track.exit).catch(() => undefined);
      await conn.voice.call("track.stop", { sessionId: conn.sessionId, trackId: track.trackId, reason }).catch(() => undefined);
      giveHeard({ type: "track", participant: track.participant, track: track.source, open: false });
    }

    async function closeAllTracks(conn: Connection, reason: string) {
      for (const track of [...conn.tracks.values()]) await closeTrack(conn, track, reason);
      if (speakingHumans.size === 0) clearBargeTimer();
    }

    let followingTracks: Promise<boolean> | undefined;
    async function followTracks(conn: Connection): Promise<boolean> {
      const current = await exits.tracks(workspace, call);
      if (!current || current.over || current.mediaEpoch !== conn.epoch) return false;
      const wanted = new Map((await microphones(workspace, call, current.tracks)).map((track) => [track.id, track]));
      for (const track of [...conn.tracks.values()]) if (!wanted.has(track.source)) await closeTrack(conn, track, "unpublished");
      for (const [id, source] of wanted) {
        const known = conn.tracks.get(id);
        if (known && known.format === hearFormat && known.state !== "failed") continue;
        if (known) await closeTrack(conn, known, "format");
        if (signal.aborted || !hearingAbort || hearingAbort.signal.aborted) break;
        await openTrack(conn, source, hearFormat);
      }
      await exits.renew(workspace, call, conn.endpoint, conn.epoch, EXIT_LEASE_SECONDS).catch((error) => log(error, "Renewing heard tracks' exits failed"));
      return true;
    }
    const followTracksOnce = (conn: Connection) => followingTracks ??= followTracks(conn).finally(() => { followingTracks = undefined; });

    async function startHearing() {
      if (hearingTask) return;
      const recognition = parts().hearing;
      if (!recognition) return;
      const conn = await ensureConnection(false);
      if (!conn) return;
      const record = await repository.call(workspace, call);
      if (!record || callOver(record.state)) return;

      const abort = new AbortController();
      hearingAbort = abort;
      const hSignal = AbortSignal.any([signal, conn.done.signal, abort.signal]);
      hearFormat = "opus";
      hearingFollowsChanges = false;
      heardBacklog = [];
      heardDropped = 0;
      let formatWaitDone = false;
      const formatChosen = new Promise<void>((resolve) => {
        formatChosenResolve = () => { if (!formatWaitDone) { formatWaitDone = true; resolve(); } };
        setTimeout(() => formatChosenResolve?.(), FORMAT_WAIT_MS).unref();
      });
      hSignal.addEventListener("abort", () => { heardWake?.(); formatChosenResolve?.(); }, { once: true });

      let currentKept = await hearing.keptSource(repository, workspace, call).catch(() => undefined);
      const hearingSession: CallHearingSession = {
        workspace, call: callView(record), fence, signal: hSignal,
        timed(utterance, stage, ms) { emitStage({ call, utterance, stage, ms }); },
        canHearPcm: conn.node.hears.includes("pcm16"),
        liveVoice() {
          const host = [...loops.values()].find(handle => handle.liveVoice && handle.listening && !handle.held);
          if (!host) return;
          host.voiceLease ??= new AbortController();
          return host.voiceLease.signal;
        },
        async hearIn(next) {
          if (!conn.node.hears.includes(next)) throw new WorkspaceError("unsupported", "The call voice service hears tracks as Opus only: it has no codec.");
          const changed = next !== hearFormat;
          hearFormat = next;
          formatChosenResolve?.();
          if (changed && !hSignal.aborted) {
            if (followingTracks) await followingTracks.catch(() => undefined);
            if (!hSignal.aborted) await followTracksOnce(conn);
          }
        },
        async *heard() {
          while (!hSignal.aborted) {
            const next = heardBacklog.shift();
            if (next) { yield next; continue; }
            await new Promise<void>((resolve) => { heardWake = resolve; });
            heardWake = undefined;
          }
        },
        async caption(caption, pcm, uses) {
          currentKept = await hearing.keptSource(repository, workspace, call).catch(() => undefined);
          if (pcm?.length && pcm.length <= 960000 && caption.final && !caption.byAgent && !hSignal.aborted) {
            for (const handle of loops.values()) {
              // A revoke and re-enable during keptSource must not move an old turn to a new listener.
              if (!uses?.lease || uses.lease.aborted || handle.voiceLease?.signal !== uses.lease || !handle.listening || handle.held) continue;
              const item = { id: caption.id, participant: caption.participant, pcm, signal: AbortSignal.any([hSignal, handle.voiceLease.signal]) };
              if (uses?.questions) {
                handle.question = item;
                setTimeout(() => { if (handle.question === item) handle.question = undefined; }, 5000).unref();
              }
              if (uses?.interpret) parts().translator?.offerAudio?.(workspace, call, caption, {
                signal: item.signal,
                read: () => item.signal.aborted || !handle.listening || handle.held ? undefined : item.pcm,
              });
            }
          }
          await captions.publish(workspace, call, fence, caption);
        },
        kept: () => currentKept,
      };

      const recognitionLoop = (async () => {
        while (!hSignal.aborted) {
          try { await recognition.run(hearingSession); }
          catch (error) { if (!hSignal.aborted) log(error, "Recognizing a call's speech failed; it is started again"); }
          await pause(FOLLOW_MS, hSignal);
        }
      })();

      hearingTask = (async () => {
        try {
          await formatChosen;
          // Follow media changes only after the recognition part chose its audio format (or the wait timed out),
          // so a media poke cannot prematurely open tracks as Opus and then close/reopen them as PCM.
          if (!hSignal.aborted) hearingFollowsChanges = true;
          while (!hSignal.aborted && conn.stream.open) {
            if (!await followTracksOnce(conn).catch((error) => { log(error, "Following a call's microphones failed"); return true; })) {
              await closeConnection("epoch_changed");
              break;
            }
            if (!await hearing.needed(repository, workspace, call).catch(() => true)) break;
            await pause(FOLLOW_MS, hSignal);
          }
        } finally {
          abort.abort("ended");
          heardWake?.();
          await closeAllTracks(conn, "ended").catch(() => undefined);
          if (heardDropped) log(undefined, `${heardDropped} pieces of heard audio were dropped: the recognition part did not keep up.`);
          await recognitionLoop;
          // Close the call-voice session once neither hearing nor speaking needs it (AGH-111),
          // before releasing hearingTask so a concurrent restart cannot bind to a closing connection.
          if (!activeSpeech && !await hearing.needed(repository, workspace, call).catch(() => false)) {
            await closeConnection("not_needed").catch(() => undefined);
          }
          if (hearingAbort === abort) { hearingAbort = undefined; hearingTask = undefined; hearingFollowsChanges = false; }
          if (!signal.aborted && await hearing.needed(repository, workspace, call).catch(() => false)) poke();
        }
      })();
    }

    async function closeOpenedVoice(conn: Connection) {
      const opened = conn.openedVoice;
      if (!opened) return;
      conn.openedVoice = undefined;
      await media.closeEntry(workspace, call, opened.endpoint, conn.epoch, opened.entryHandle, opened.producerId).catch(() => undefined);
    }

    async function ensureVoiceOpen(conn: Connection, agent: CallAgentRecord, allowAttendeeTurn: boolean): Promise<OpenedVoice> {
      if (conn.openedVoice && conn.openedVoice.delegation === agent.delegation) return conn.openedVoice;
      if (conn.openedVoice && conn.openedVoice.delegation !== agent.delegation) {
        if (activeSpeech && activeSpeech.delegation !== agent.delegation) {
          throw new WorkspaceError("conflict", "Another agent already speaks in this call.");
        }
        // Previous speaker finished: close its idle entry before opening the next authorized speaker's entry (AGH-025).
        await closeOpenedVoice(conn);
      }
      if (voiceOpening && connection === conn) return voiceOpening;
      const opening = (async (): Promise<OpenedVoice> => {
        const opId = idOf("voice-open", workspace, call, String(conn.epoch), agent.delegation, String(now()));
        const opened = await conn.voice.call("voice.open", { operationId: opId, sessionId: conn.sessionId });
        const entry = await media.openEntry(workspace, call, { endpoint: agent.endpoint, participant: agent.participant }, {
          operationId: opId, source: opened.source, trackSource: "microphone", rtpParameters: opened.rtpParameters,
          ...(opened.srtp ? { srtp: opened.srtp } : {}), ...(allowAttendeeTurn ? { allowAttendeeTurn: true } : {}),
        });
        await conn.voice.call("voice.start", { sessionId: conn.sessionId, target: entry.target, ...(entry.recvSrtp ? { srtp: entry.recvSrtp } : {}) });
        const result: OpenedVoice = {
          delegation: agent.delegation, endpoint: agent.endpoint, participant: agent.participant,
          entryHandle: entry.entryHandle, producerId: entry.producerId,
        };
        if (connection === conn) {
          conn.openedVoice = result;
        } else {
          await media.closeEntry(workspace, call, result.endpoint, conn.epoch, result.entryHandle, result.producerId).catch(() => undefined);
        }
        return result;
      })();
      voiceOpening = opening;
      try { return await opening; } finally { if (voiceOpening === opening) voiceOpening = undefined; }
    }

    async function play(delegation: string, utterance: SayInput): Promise<Spoken> {
      const { agent, allowAttendeeTurn } = await checkMaySpeak(workspace, call, delegation);
      // Loop until no prior utterance is active so concurrent `play` calls never race through `voice.clear`.
      while (activeSpeech) {
        if (activeSpeech.delegation !== delegation) {
          // Hosting agent has priority over an attending agent and preempts it cleanly (AGH-025).
          if (agent.role === "host" && activeSpeech.role === "attendee") {
            const prev = activeSpeech;
            await clearPersistedFloor(workspace, call, prev.delegation).catch(() => undefined);
            cancelLocal(prev.delegation, "replaced");
            await Promise.race([
              prev.done,
              new Promise<number>((resolve) => { const t = setTimeout(() => resolve(0), CLEAR_WAIT_MS); t.unref?.(); }),
            ]).catch(() => 0);
            if (activeSpeech === prev) {
              prev.resolveDone(prev.playedMs);
              activeSpeech = undefined;
            }
            continue;
          }
          throw new WorkspaceError("conflict", "Another agent already speaks in this call.");
        }
        if (!utterance.interrupt) throw new WorkspaceError("conflict", "This agent is already speaking.");
        const prev = activeSpeech;
        cancelLocal(delegation, "replaced");
        await Promise.race([
          prev.done,
          new Promise<number>((resolve) => { const t = setTimeout(() => resolve(0), CLEAR_WAIT_MS); t.unref?.(); }),
        ]).catch(() => 0);
        if (activeSpeech === prev) {
          prev.resolveDone(prev.playedMs);
          activeSpeech = undefined;
        }
      }
      // Reserve `activeSpeech` synchronously before any async RPC so a second caller sees it immediately.
      let resolveDone!: (playedMs: number) => void;
      const done = new Promise<number>((resolve) => { resolveDone = resolve; });
      const speech: ActiveSpeech = {
        id: utterance.id, num: 0, delegation, participant: agent.participant, role: agent.role,
        abort: new AbortController(), playedMs: 0, done, resolveDone,
      };
      // A generator blocked in a provider read cannot see a break in the consumer loop.
      if (utterance.cancelAudio) speech.abort.signal.addEventListener("abort", utterance.cancelAudio, { once: true });
      activeSpeech = speech;
      const abortedOut = (): Spoken => ({
        utterance: utterance.id,
        playedMs: speech.playedMs,
        interrupted: speech.interrupted ?? "stopped",
      });

      try {
        const conn = await ensureConnection(true);
        if (speech.abort.signal.aborted || activeSpeech !== speech) return abortedOut();
        if (!conn) throw new WorkspaceError("not_configured", "This workspace has no call voice service or media room, so an agent cannot speak into the call.");
        if (!conn.node.speaks.includes(utterance.format)) {
          throw new WorkspaceError("unsupported", `The call voice service cannot speak ${utterance.format} audio.`);
        }
        // Load the setting once per utterance so reading a voice event never blocks the media stream.
        const [delay] = await Promise.all([bargeInMs(), ensureVoiceOpen(conn, agent, allowAttendeeTurn)]);
        if (speech.abort.signal.aborted || activeSpeech !== speech || connection !== conn) return abortedOut();
        // Lift any stale hold at the call-voice service now that we verified `!agent.held`.
        await conn.voice.call("voice.clear", { sessionId: conn.sessionId, hold: false }, { timeoutMs: AGENT_REQUEST_MS }).catch(() => undefined);
        if (speech.abort.signal.aborted || activeSpeech !== speech || connection !== conn || !conn.stream.open) return abortedOut();

        const num = ++conn.nextUtterance;
        speech.num = num;
        const sampleRate = utterance.format === "pcm16"
          ? (utterance.sampleRate && (VOICE_PCM.sayRates as readonly number[]).includes(utterance.sampleRate) ? utterance.sampleRate : 24_000)
          : undefined;

      const startedAt = now();
      await Promise.all([
        repository.putVoiceUtterance({
          workspace, call, id: utterance.id, delegation, participant: agent.participant, format: utterance.format,
          ...(sampleRate !== undefined ? { sampleRate } : {}),
          ...(utterance.text !== undefined ? { text: utterance.text } : {}),
          ...(utterance.language !== undefined ? { language: utterance.language } : {}),
          interrupt: Boolean(utterance.interrupt), state: "playing", playedMs: 0,
          createdAt: startedAt, updatedAt: startedAt,
        }).catch((error) => log(error, "Recording a voice utterance failed")),
        setState(workspace, call, delegation, "speaking", { utterance: utterance.id }).catch(() => undefined),
      ]);

      if (!speech.abort.signal.aborted && activeSpeech === speech && connection === conn && conn.stream.open) {
        conn.stream.send({ type: "utterance", utterance: num, format: utterance.format, ...(sampleRate !== undefined ? { sampleRate } : {}) });
        speech.bargeDelay = delay;
        armBargeIn(conn);
      } else {
        speech.interrupted ??= "stopped";
        speech.abort.abort(speech.interrupted);
      }
      let seq = 0;
      let timestamp = 0;
      let firstSent = false;
      const streamReadStart = performance.now();
      const frames = utterance.format === "opus" ? oggOpusPackets(utterance.audio) : pcmFrames(utterance.audio, sampleRate ?? 24_000);
      try {
        for await (const payload of frames) {
          if (speech.abort.signal.aborted || !conn.stream.open) break;
          if (!firstSent) {
            firstSent = true;
            const firstMs = (utterance.synthMs ?? 0) + Math.max(0, performance.now() - streamReadStart);
            emitStage({ call, utterance: utterance.id, stage: "synthesize", ms: firstMs });
            const playStart = performance.now();
            conn.stream.sendFrame({ direction: "say", format: utterance.format, stream: num, sequence: seq++, timestamp, voice: true, payload });
            emitStage({ call, utterance: utterance.id, stage: "play", ms: Math.max(0, performance.now() - playStart) });
            if (utterance.text) {
              await captions.publish(workspace, call, fence, {
                id: utterance.id, participant: agent.participant, byAgent: true, text: utterance.text, final: true,
                ...(utterance.language ? { language: utterance.language } : {}), startAt: now(),
              }).catch((error) => log(error, "Publishing an agent caption failed"));
            }
          } else {
            conn.stream.sendFrame({ direction: "say", format: utterance.format, stream: num, sequence: seq++, timestamp, voice: true, payload });
          }
          const durationMs = utterance.format === "opus" ? (opusPacketMs(payload) ?? 20) : 20;
          timestamp = (timestamp + Math.round(durationMs * 48)) >>> 0;
        }
        if (!speech.abort.signal.aborted && conn.stream.open) {
          conn.stream.send({ type: "end", utterance: num });
          const text = utterance.transcript?.();
          if (firstSent && text) {
            await captions.publish(workspace, call, fence, {
              id: utterance.id, participant: agent.participant, byAgent: true, text, final: true,
              ...(utterance.language ? { language: utterance.language } : {}), startAt: now(),
            }).catch(error => log(error, "Publishing live speech captions failed"));
          }
        }
      } catch (error) {
        if (!speech.abort.signal.aborted) {
          // A failed provider cannot send end. Clear this utterance so the floor is released.
          if (activeSpeech === speech) cancelLocal(delegation, "stopped");
          log(error, "Streaming an agent utterance failed");
        }
      }

      // Wait for call-voice to finish playing (or confirm `clear` within CLEAR_WAIT_MS).
      let playedMs = speech.playedMs;
      if (speech.abort.signal.aborted) {
        playedMs = await Promise.race([
          speech.done,
          new Promise<number>((resolve) => { const t = setTimeout(() => resolve(speech.playedMs), CLEAR_WAIT_MS); t.unref?.(); }),
        ]);
      } else if (conn.stream.open) {
        const waitAbort = new Promise<number>((resolve) => {
          speech.abort.signal.addEventListener("abort", () => {
            const t = setTimeout(() => resolve(speech.playedMs), CLEAR_WAIT_MS);
            t.unref?.();
          }, { once: true });
        });
        playedMs = await Promise.race([speech.done, waitAbort]);
      }

      if (!speech.playbackComplete) speech.interrupted ??= "stopped";
      speech.resolveDone(playedMs);
      if (activeSpeech === speech) {
        clearBargeTimer();
        activeSpeech = undefined;
      }

      const spoken: Spoken = { utterance: utterance.id, playedMs, ...(speech.interrupted ? { interrupted: speech.interrupted } : {}) };
      const finalState: VoiceUtteranceRecord["state"] = speech.interrupted ? "interrupted" : "done";
      await repository.putVoiceUtterance({
        workspace, call, id: utterance.id, delegation, participant: agent.participant, format: utterance.format,
        ...(sampleRate !== undefined ? { sampleRate } : {}),
        ...(utterance.text !== undefined ? { text: utterance.text } : {}),
        ...(utterance.language !== undefined ? { language: utterance.language } : {}),
        interrupt: Boolean(utterance.interrupt), state: finalState, playedMs,
        ...(speech.interrupted ? { interrupted: speech.interrupted } : {}),
        createdAt: startedAt, updatedAt: now(),
      }).catch(() => undefined);

      // Return tile state to listening or idle unless another utterance took over or the agent was held/left/blocked.
      if (!activeSpeech) {
        const after = await repository.callAgent(workspace, call, delegation).catch(() => undefined);
        if (after && after.leftAt === undefined && !after.held && after.state === "speaking") {
          const isListening = (await repository.listening(workspace, call).catch(() => [])).some((row) => row.participant === after.participant);
          await setState(workspace, call, delegation, isListening ? "listening" : "idle").catch(() => undefined);
        }
      }

      loops.get(delegation)?.spoken.push(spoken);
      return spoken;
      } finally {
        if (utterance.cancelAudio) speech.abort.signal.removeEventListener("abort", utterance.cancelAudio);
        if (activeSpeech === speech) {
          clearBargeTimer();
          activeSpeech = undefined;
        }
        // An attending agent's brief floor turn ends automatically once its utterance finishes or is interrupted (AGH-025).
        if (agent.role === "attendee") {
          await clearPersistedFloor(workspace, call, delegation).catch(() => undefined);
          if (connection?.openedVoice?.delegation === delegation) {
            await closeOpenedVoice(connection).catch(() => undefined);
          }
        }
        speech.resolveDone(speech.playedMs);
      }
    }

    // Drain any utterances handed off via Migration 334 from another process.
    let draining = false;
    async function drainQueuedOnce() {
      if (draining || signal.aborted) return;
      draining = true;
      try {
        for (const row of await repository.queuedVoiceUtterances(workspace, call)) {
          if (signal.aborted) break;
          const bytes = row.audioBase64 ? Buffer.from(row.audioBase64, "base64") : new Uint8Array(0);
          // Clear audio_base64 immediately on claim so no audio remains in the database.
          await repository.putVoiceUtterance({ ...row, audioBase64: undefined, state: "playing", updatedAt: now() });
          try {
            await play(row.delegation, {
              id: row.id, format: row.format, sampleRate: row.sampleRate, interrupt: row.interrupt,
              text: row.text, language: row.language,
              audio: (async function* () { if (bytes.byteLength) yield bytes; })(),
            });
          } catch (error) {
            await repository.putVoiceUtterance({ ...row, audioBase64: undefined, state: "cancelled", updatedAt: now() }).catch(() => undefined);
            log(error, "Playing a handed-off voice utterance failed");
          }
        }
      } finally { draining = false; }
    }

    // Forward all published captions to any listening agent loop.
    const stopCaptions = captions.listen((message) => {
      if (message.type !== "caption" || message.workspace !== workspace || message.call !== call) return;
      for (const handle of loops.values()) {
        if (handle.listening) handle.captions.push(message.caption);
      }
    });

    async function syncLoops() {
      const record = await repository.call(workspace, call);
      if (!record || callOver(record.state)) return;
      const activeAgents = (await repository.callAgents(workspace, call)).filter((a) => a.leftAt === undefined);
      const listeningSet = new Set((await repository.listening(workspace, call)).map((row) => row.participant));
      const loopAgents = new Map(activeAgents.map((a) => [a.delegation, a]));

      // Cancel active speech if the speaking agent was held or left on another process.
      if (activeSpeech) {
        const currentAgent = activeAgents.find((a) => a.delegation === activeSpeech!.delegation);
        if (!currentAgent) cancelLocal(activeSpeech.delegation, "stopped");
        else if (currentAgent.held) cancelLocal(activeSpeech.delegation, "held");
      }

      // Stop loops for agents that left.
      for (const [delegationId, handle] of loops) {
        const agent = loopAgents.get(delegationId);
        if (!agent) {
          handle.voiceLease?.abort();
          handle.abort.abort("left");
          loops.delete(delegationId);
        } else {
          handle.held = agent.held;
          handle.listening = listeningSet.has(agent.participant);
          if (!handle.listening || agent.held) {
            handle.voiceLease?.abort();
            handle.voiceLease = undefined;
            handle.question = undefined;
          }
        }
      }

      const loopPart = parts().loop;
      if (!loopPart || !loopAgents.size) return;
      const activeDelegations = await delegations()?.inForce(workspace, { type: CALL_RESOURCE, id: call }).catch(() => []) ?? [];
      const byId = new Map(activeDelegations.map((d) => [d.id, d]));

      for (const [delegationId, agent] of loopAgents) {
        if (loops.has(delegationId)) continue;
        const delegation = byId.get(delegationId);
        if (!delegation) continue;
        const participant = await repository.participant(workspace, agent.participant);
        if (!participant) continue;
        const endpoints = await repository.endpoints(workspace, call);
        const loopAbort = new AbortController();
        const lSignal = AbortSignal.any([signal, loopAbort.signal]);
        const handle: LoopHandle = {
          delegation: delegationId, participant: agent.participant, abort: loopAbort,
          held: agent.held, listening: listeningSet.has(agent.participant),
          captions: queueOf<Caption>(lSignal),
          voices: queueOf<{ participant: string; speaking: boolean; at: number }>(lSignal),
          spoken: queueOf<Spoken>(lSignal),
          done: Promise.resolve(),
        };
        const agentSession: CallAgentSession = {
          workspace, call: callView(record), fence, signal: lSignal, delegation,
          participant: participantView(participant, endpoints),
          timed(utterance, stage, ms) { emitStage({ call, utterance, stage, ms }); },
          async acting() {
            const person = (await memberships?.people(workspace, [delegation.appointedBy]).catch(() => []))?.[0];
            const membership = (await memberships?.of(delegation.appointedBy).catch(() => []))?.find((w) => w.id === workspace);
            const ctx: ExecutionContext = {
              workspace,
              actor: {
                id: delegation.appointedBy, name: person?.name ?? delegation.appointedBy, kind: "person",
                agent: { id: delegation.agent.id, name: delegation.agent.name },
              },
              ...(membership?.role ? { role: membership.role } : {}),
              scopes: ["read", "write"], channel: "page", requestId: randomUUID(),
            };
            return withAppointment(ctx, delegation);
          },
          async roster(): Promise<ParticipantView[]> {
            const [ps, eps] = await Promise.all([repository.participants(workspace, call), repository.endpoints(workspace, call)]);
            return ps.filter((p) => p.admission === "admitted").map((p) => participantView(p, eps));
          },
          listening: () => handle.listening,
          enableLiveVoice() { if (delegation.role === "host") handle.liveVoice = true; },
          takeQuestion(id, participant) {
            const item = handle.question;
            if (!item || item.id !== id || item.participant !== participant || !handle.listening || handle.held) return;
            handle.question = undefined;
            const signal = AbortSignal.any([lSignal, item.signal]);
            return { signal, read: () => signal.aborted || !handle.listening || handle.held ? undefined : item.pcm };
          },
          captions: () => handle.captions.iterate(),
          captionsAfter: async (after = 0, limit) => handle.listening ? captions.kept(workspace, call, after, limit) : [],
          voices: () => handle.voices.iterate(),
          spoken: () => handle.spoken.iterate(),
          async started(run: string) {
            await delegations()?.bind(delegation.id, { run });
          },
          held: () => handle.held,
          floor: () => floor(workspace, call),
          state(nextState: AgentState, detail?: { utterance?: string; reason?: string }) {
            const mapped: { utterance?: string; blocked?: AgentBlock } | undefined = detail
              ? { ...(detail.utterance !== undefined ? { utterance: detail.utterance } : {}), ...(nextState === "blocked" ? { blocked: "failed" as const } : {}) }
              : undefined;
            void setState(workspace, call, delegation.id, nextState, mapped).catch(() => undefined);
          },
        };
        loops.set(delegationId, handle);
        handle.done = (async () => {
          while (!lSignal.aborted) {
            try { await loopPart.run(agentSession); }
            catch (error) { if (!lSignal.aborted) log(error, "Running a call agent loop failed; it is started again"); }
            await pause(FOLLOW_MS, lSignal);
          }
        })();
      }
    }

    let wakeLoop: (() => void) | undefined;
    const poke = () => wakeLoop?.();
    const stopMedia = media.onChange((w, c) => { if (w === workspace && c === call) { poke(); if (connection && hearingAbort && !hearingAbort.signal.aborted && hearingFollowsChanges) void followTracksOnce(connection).catch(() => false); } });
    signal.addEventListener("abort", () => poke(), { once: true });

    activeCalls.set(key, {
      play,
      cancel: cancelLocal,
      poke,
      drainQueued: () => { void drainQueuedOnce(); },
      isHostSpeaking: () => Boolean(activeSpeech && activeSpeech.role === "host" && !activeSpeech.abort.signal.aborted),
      hasHumanSpeaking: () => speakingHumans.size > 0,
    });

    try {
      while (!signal.aborted) {
        await syncLoops().catch((error) => log(error, "Syncing call agent loops failed"));
        await drainQueuedOnce().catch((error) => log(error, "Draining queued voice utterances failed"));
        if (!hearingTask && await hearing.needed(repository, workspace, call).catch(() => false)) {
          await startHearing().catch((error) => log(error, "Starting call hearing failed"));
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const timer = setTimeout(done, FOLLOW_MS);
          timer.unref();
          function done() { clearTimeout(timer); wakeLoop = undefined; resolve(); }
          wakeLoop = done;
        });
      }
    } finally {
      activeCalls.delete(key);
      stopMedia();
      stopCaptions();
      for (const handle of loops.values()) handle.abort.abort("ended");
      await Promise.all([...loops.values()].map((h) => h.done));
      loops.clear();
      hearingAbort?.abort("ended");
      await hearingTask?.catch(() => undefined);
      await closeConnection("ended");
    }
  }

  /**
   * Speaks audio into the call as the appointed agent (AGH-120). On the holder, streams directly in memory;
   * on another process, hands off through `rtc_voice_utterances` and waits for completion.
   */
  async function say(workspace: string, call: string, delegation: string, utterance: SayInput): Promise<Spoken> {
    const local = activeCalls.get(voiceSessionKey(workspace, call));
    if (local) return local.play(delegation, utterance);

    // Not held locally: validate, buffer audio for handoff (cleared on claim), and wait for the holder.
    const { agent } = await checkMaySpeak(workspace, call, delegation);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of utterance.audio) {
      total += chunk.byteLength;
      if (total > MAX_HANDOFF_BYTES) throw new WorkspaceError("invalid_input", "This spoken audio is too large to hand over.");
      chunks.push(chunk);
    }
    const audioBase64 = Buffer.concat(chunks).toString("base64");
    const createdAt = now();
    await repository.putVoiceUtterance({
      workspace, call, id: utterance.id, delegation, participant: agent.participant, format: utterance.format,
      ...(utterance.sampleRate !== undefined ? { sampleRate: utterance.sampleRate } : {}),
      ...(utterance.text !== undefined ? { text: utterance.text } : {}),
      ...(utterance.language !== undefined ? { language: utterance.language } : {}),
      interrupt: Boolean(utterance.interrupt), audioBase64, state: "queued", playedMs: 0,
      createdAt, updatedAt: createdAt,
    });
    await wake(workspace, call).catch(() => undefined);
    if (bus) await bus.publish(UTTERANCES_CHANNEL, JSON.stringify({ workspace, call, id: utterance.id })).catch(() => false);
    const deadline = now() + HANDOFF_TIMEOUT_MS;
    while (now() < deadline) {
      // If this process became the holder while waiting, drain directly.
      activeCalls.get(voiceSessionKey(workspace, call))?.drainQueued();
      const row = await repository.voiceUtterance(workspace, call, utterance.id);
      if (!row) return { utterance: utterance.id, playedMs: 0, interrupted: "stopped" };
      if (row.state === "done" || row.state === "interrupted") {
        return { utterance: utterance.id, playedMs: row.playedMs, ...(row.interrupted ? { interrupted: row.interrupted } : {}) };
      }
      if (row.state === "cancelled") throw new WorkspaceError("unavailable", "The agent's speech could not be played in the call.");
      await new Promise((resolve) => setTimeout(resolve, HANDOFF_POLL_MS));
    }
    throw new WorkspaceError("unavailable", "No worker picked up the agent's speech in time.");
  }

  /**
   * Stops what the agent is saying immediately, from whichever process was asked (AGH-004, AGH-175, AGH-302):
   * cancels local playback and sends `voice.clear` directly to the call voice service.
   */
  async function clear(workspace: string, call: string, delegation: string, hold?: boolean): Promise<{ utterance?: string; playedMs: number }> {
    const local = activeCalls.get(voiceSessionKey(workspace, call));
    const localCut = local ? local.cancel(delegation, hold ? "held" : "stopped") : { playedMs: 0 };
    const client = await voiceClient();
    const record = await repository.call(workspace, call);
    if (client && record) {
      const sessionId = idOf("call-voice", workspace, call, String(record.mediaEpoch));
      try {
        const answer = await client.call("voice.clear", { sessionId, ...(hold !== undefined ? { hold } : {}) }, { timeoutMs: AGENT_REQUEST_MS });
        return {
          ...(localCut.utterance !== undefined ? { utterance: localCut.utterance } : {}),
          playedMs: Math.max(localCut.playedMs, answer.playedMs),
        };
      } catch (error) {
        if (!(error instanceof CallVoiceError && error.code === "not_found")) log(error, "Clearing an agent's voice at the call voice service failed");
      }
    }
    return localCut;
  }

  /** Turns an agent's hearing of the room on or off; everyone in the call sees it (AGH-110, AGH-111). */
  async function listening(context: ExecutionContext, call: string, delegation: string, on: boolean, notes = false): Promise<ListeningState[]> {
    const agent = await repository.callAgent(context.workspace, call, delegation);
    if (!agent || agent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (on) {
      const alreadyHeard = await hearing.needed(repository, context.workspace, call);
      if (!alreadyHeard) await hearing.admit(context, call);
    }
    const list = await repository.atomically(async (store) => {
      const c = await store.call(context.workspace, call);
      if (!c || callOver(c.state)) throw new WorkspaceError("conflict", "This call has ended.");
      const current = await store.callAgent(context.workspace, call, delegation);
      if (!current || current.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
      if (on) {
        await store.putListening({
          workspace: context.workspace, call, participant: current.participant, delegation: current.delegation,
          by: context.actor.id, since: now(), notes,
        });
      } else {
        await store.removeListening(context.workspace, call, current.participant);
      }
      await store.putCall({ ...c, revision: c.revision + 1 });
      return listeningViews(store, context.workspace, call);
    });
    if (on) await wake(context.workspace, call);
    media.poke(context.workspace, call);
    activeCalls.get(voiceSessionKey(context.workspace, call))?.poke();
    return list;
  }

  /** Whether an appointed agent can speak into a call now (AGH-105, AGH-120). */
  async function speakingAvailable(context: ExecutionContext): Promise<Availability> {
    const callsReady = await callsAvailable(context);
    if (callsReady.state !== "ready") return callsReady;
    if (!await voiceClient()) return { state: "not_configured", reason: "This workspace has no call voice service, so an agent cannot speak into a call. An administrator sets its address and secret." };
    if (!await media.configured()) return { state: "not_configured", reason: "This workspace has no media service, so an agent cannot speak into a call." };
    return { state: "ready" };
  }

  return {
    carry, say, clear, listening, speakingAvailable, floor, grantFloor, releaseFloor,
    poke(workspace: string, call: string) { activeCalls.get(voiceSessionKey(workspace, call))?.poke(); },
    close() { stopUtterances?.(); },
  };
}
export type CallVoice = ReturnType<typeof createCallVoice>;
