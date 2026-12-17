import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Principal } from "@open-workspace/core/api";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import {
  joinTranscript, readVoiceClientMessage, VOICE_AUDIO, VOICE_LIMITS, VOICE_PROTOCOL, VOICE_ROUTE, VOICE_SESSIONS_ROUTE, VOICE_TRANSCRIPTIONS_ROUTE, voiceEndings,
  voiceSessionEndSchema, voiceSessionRequestSchema, voiceSessionStartSchema, voiceStateSchema,
  type VoiceEnding, type VoiceEngine, type VoiceOutcome, type VoiceRefusal, type VoiceServerMessage, type VoiceSessionEnd, type VoiceSessionRequest, type VoiceSessionStart, type VoiceState,
} from "@open-workspace/core/voice";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import { contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerContext } from "@open-workspace/server-core/module";
import { isAllowedOrigin, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { acceptWebSocket, closeCodes, type WebSocketConnection } from "@open-workspace/server-core/websocket";
import type { Calls, DeclaredUse, Refused, SpeechSession } from "./calls.ts";
import { secondsOf } from "./engines/audio.ts";
import type { ModelsRepository } from "./repository.ts";
import { writeVoiceSessionAudit } from "./voice-audit.ts";
import { voiceChoices, voiceKeys, type VoiceChoices } from "./voice-settings.ts";

/*
 * The voice endpoint (V1, V4; docs/design/voice-input.md, sections 3, 5 and 9; the protocol is
 * platform/core/src/voice.ts). A session starts with an HTTP call that makes every check, so the WebSocket only
 * redeems a ticket: who is calling, the use and its switch, the engines the organization allows, the policy on where
 * speech may go, the budget, and at most two sessions open for one person. Then audio streams in and text streams
 * back, through the models module's calls, which hold the key and the place on the connection's queue.
 *
 * - Audio lives in memory for the length of a session and is kept nowhere: not on disk, not in logs, not in events.
 * - Each session writes one audit record: who, the use, the engine and connection, the seconds and how it ended,
 *   never the audio or the words (VOI-011).
 * - With an engine on the person's device the server hears nothing: it starts the session, with the same checks and
 *   limits, and the client reports how it ended, which is what the audit holds (V4).
 * - Starting a session is a route of the page and the apps, not a capability: a program cannot listen for a person
 *   (VOI-042). What voice input is for a person, and their own choices, are capabilities like every setting.
 *
 * Sessions and tickets are this process's: a ticket is redeemed at the server that made it. Several servers behind
 * one address need the session's start and its socket to reach the same one, or tickets kept where all of them read
 * (DESIGN.md, "Open").
 */

/** The record every session leaves in the audit log, under this name where a capability's id stands. */
export { VOICE_AUDIT } from "./voice-audit.ts";

const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};
const refusals: Record<Refused, VoiceRefusal> = { off: "off", no_engine: "no_engine", policy: "policy", budget: "budget", unavailable: "unavailable", unsupported: "no_engine" };
const codes: Record<VoiceRefusal, ErrorCode> = {
  off: "not_enabled", no_engine: "not_configured", policy: "forbidden", budget: "rate_limited", busy: "unavailable", unavailable: "unavailable", too_many: "rate_limited", device_only: "forbidden",
};

/** Voice input refused, with which of the reasons a client shows it by. */
class VoiceRefused extends WorkspaceError {
  readonly voice: VoiceRefusal;
  constructor(voice: VoiceRefusal, message: string) {
    super(codes[voice], message, { detail: { voice }, retryable: voice === "busy" || voice === "unavailable" || voice === "too_many" });
    this.voice = voice;
  }
}
const refusalOf = (error: unknown): VoiceRefusal | undefined => {
  if (error instanceof VoiceRefused) return error.voice;
  const detail = isWorkspaceError(error) ? error.toBody().detail : undefined;
  const state = typeof detail === "object" ? detail.state as Refused | undefined : undefined;
  return state ? refusals[state] : undefined;
};

interface Session {
  id: string;
  user: string;
  workspace: string;
  use: DeclaredUse;
  engine: VoiceEngine;
  context: ExecutionContext;
  language: string;
  purpose?: "input" | "message";
  hints: string[];
  maxSeconds: number;
  startedAt: number;
  /** The ticket of a server session, until it is redeemed; when it stops being accepted. */
  ticket?: string;
  expiresAt: number;
  /** Listening now: a device's session from its start, the server's once its ticket is redeemed. */
  open: boolean;
  /** Set once the session ended, so that it is audited once. */
  ended?: Promise<void>;
}

export interface VoiceOptions {
  calls: Calls;
  uses: ReadonlyMap<string, DeclaredUse>;
  repository: ModelsRepository;
  configuration: ConfigurationService;
  audit: AuditRepository;
  /** Whether what is said into a voice use is tidied for the caller before it is sent (tidy.ts, VOI-013). */
  tidies?(use: string, context: ExecutionContext): Promise<boolean>;
  now?(): number;
  /** How long a session may go without audio, and how long a socket may wait for its `start`. */
  idleMs?: number;
}

export function serveVoice(server: ServerContext, options: VoiceOptions): { capabilities: Capability[]; close(): Promise<void> } {
  const { app, http, config, identify, allow, isOn } = server;
  const { calls, uses, repository, configuration, audit } = options;
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? VOICE_LIMITS.idleSeconds * 1000;
  const page = config.url && URL.canParse(config.url) ? new URL(config.url).origin : undefined;
  const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const sessions = new Map<string, Session>();
  const tickets = new Map<string, Session>();
  const sockets = new Set<WebSocketConnection>();
  const pendingAudits = new Set<Promise<void>>();

  /** Sessions whose ticket ran out unredeemed, or whose device never said how it ended, are let go. */
  function sweep() {
    for (const session of sessions.values()) {
      if (session.ended || session.expiresAt > now()) continue;
      void end(session, "failed", 0, "unavailable").catch(() => undefined);
    }
  }
  const sweeping = setInterval(sweep, 5_000);
  sweeping.unref();

  /** One record per session: names and numbers, never the audio or the words (VAT-16). */
  function end(session: Session, outcome: VoiceOutcome, seconds: number, error?: string, engine?: Pick<SpeechSession, "connection" | "model">): Promise<void> {
    if (session.ended) return session.ended;
    sessions.delete(session.id);
    if (session.ticket) tickets.delete(session.ticket);
    const metadata = { id: session.id, use: session.use.declaration.id, engine: session.engine,
      ...(engine ? { connection: engine.connection.id, model: engine.model.model } : {}) };
    const result = { outcome, seconds, error };
    const context = session.context;
    const at = now();
    const pending = writeVoiceSessionAudit(audit, context, metadata, result, at);
    session.ended = pending;
    pendingAudits.add(pending);
    void pending.then(() => pendingAudits.delete(pending), () => {
      pendingAudits.delete(pending);
      app.log.error({ session: metadata.id }, "Could not persist the terminal voice audit.");
    });
    return pending;
  }

  function declared(id: string) {
    const use = uses.get(id);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${id}.`);
    if (use.declaration.kind !== "transcription") throw new WorkspaceError("invalid_input", `${use.declaration.label} (${id}) is not a use of speech recognition.`);
    return use;
  }

  /**
   * Which engine a session of this use would take for this caller, or why none: the first, in the order the person
   * and the organization prefer, that the organization allows, the conversation admits, the client has, and, for the
   * server's, that passes the use's switch, the policy and the budget.
   */
  async function choose(use: DeclaredUse, context: ExecutionContext, choices: VoiceChoices, request: Pick<VoiceSessionRequest, "encrypted" | "recognizers">) {
    const setting = await repository.use(context.workspace, use.declaration.id);
    if (setting && !setting.enabled) {
      throw new VoiceRefused("off", `Voice input is turned off for ${use.declaration.label} in your organization. An administrator can turn it on in Admin › Apps › AI models.`);
    }
    let server: unknown;
    let partials = false;
    for (const engine of choices.engines) {
      if (engine === "server") {
        if (request.encrypted) continue;
        try { ({ partials } = await calls.ready(use.declaration.id, context)); return { engine, partials }; } catch (error) { server = error; }
      } else if (request.recognizers?.includes(engine) && !(engine === "vendor" && (request.encrypted || choices.companyOnly))) {
        return { engine, partials: true };
      }
    }
    if (request.encrypted) {
      throw new VoiceRefused("device_only", choices.engines.includes("device")
        ? "This conversation is end-to-end encrypted, so only your device may listen, and this browser has no recognizer that works on the device."
        : "This conversation is end-to-end encrypted, so only your device may listen, and your organization does not allow recognition on the device. An administrator allows it in Admin › Apps › Models.");
    }
    if (server) {
      const voice = refusalOf(server);
      if (voice) throw new VoiceRefused(voice, server instanceof Error ? server.message : String(server));
      throw server;
    }
    throw new VoiceRefused("no_engine", "Your organization allows no speech engine this device can use. An administrator chooses the engines in Admin.");
  }

  async function reserve(principal: Principal, request: VoiceSessionRequest, channel: ExecutionContext["channel"], requestId: string, recording = false) {
    if (principal.kind !== "person") throw new WorkspaceError("forbidden", "Voice input needs a person.");
    const context = contextFor(principal, channel, requestId);
    const use = declared(request.use);
    const choices = await voiceChoices(configuration, context, request.purpose);
    const { engine, partials } = await choose(use, context, choices, request);
    sweep();
    if (listening(context.actor.id) >= VOICE_LIMITS.sessions) throw tooMany();
    const language = request.language ?? choices.language ?? context.localization?.uiLocale ?? "en-US";
    const session: Session = {
      id: randomUUID(), user: context.actor.id, workspace: context.workspace, use, engine, context, language, purpose: request.purpose, hints: request.hints ?? [], maxSeconds: choices.maxSeconds,
      open: recording || engine !== "server", startedAt: now(), expiresAt: recording ? Number.MAX_SAFE_INTEGER : engine === "server" ? now() + VOICE_LIMITS.ticketSeconds * 1000 : now() + (choices.maxSeconds + 60) * 1000,
    };
    sessions.set(session.id, session);
    return { session, partials, choices };
  }

  async function start(principal: Principal, request: VoiceSessionRequest, channel: ExecutionContext["channel"], requestId: string): Promise<VoiceSessionStart> {
    const { session, partials, choices } = await reserve(principal, request, channel, requestId);
    const { engine, language, maxSeconds } = session;
    const common = { session: session.id, language, maxSeconds, silenceSeconds: choices.silenceSeconds, ending: choices.ending };
    if (engine !== "server") return { engine, ...common };
    session.ticket = randomBytes(32).toString("base64url");
    tickets.set(session.ticket, session);
    return { engine, ticket: session.ticket, expiresAt: session.expiresAt, partials, ...common };
  }

  /** The sessions one person has listening now. A ticket not redeemed yet is not one; redeeming it asks again. */
  const listening = (user: string) => [...sessions.values()].filter((session) => session.user === user && session.open && !session.ended).length;
  const tooMany = () => new VoiceRefused("too_many", `Voice input is already listening in ${VOICE_LIMITS.sessions} places for you. Finish one of them first.`);

  /** What voice input is for the caller and one use, without starting anything. */
  async function state(context: ExecutionContext, input: Pick<VoiceSessionRequest, "use" | "encrypted" | "recognizers">): Promise<VoiceState> {
    const use = declared(input.use);
    const choices = await voiceChoices(configuration, context);
    const base = {
      use: input.use, engines: choices.engines, ...(choices.language ?? context.localization?.uiLocale ? { language: choices.language ?? context.localization?.uiLocale } : {}),
      ending: choices.ending, silenceSeconds: choices.silenceSeconds, maxSeconds: choices.maxSeconds, shortcut: choices.shortcut, may: choices.may,
    };
    try {
      const { engine } = await choose(use, context, choices, input);
      // The words of an end-to-end encrypted conversation stay on the device: they are never tidied by a model.
      const tidy = !input.encrypted && await options.tidies?.(input.use, context);
      return { ...base, state: "ready", engine, ...(tidy ? { tidy } : {}) };
    } catch (error) {
      const refusal = refusalOf(error);
      if (!refusal) throw error;
      return { ...base, state: "unavailable", refusal, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const send = (websocket: WebSocketConnection, message: VoiceServerMessage) => websocket.send(JSON.stringify(message));

  async function open(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const own = isAllowedOrigin(request, page, trustedProxy);
    const principal = own ? await identify(request).catch((error: unknown) => { app.log.error(error); return undefined; }) : undefined;
    const enabled = principal?.workspace && await isOn(principal.workspace.id);
    if (socket.destroyed) return;
    const websocket = acceptWebSocket(request, socket, head, { protocols: [VOICE_PROTOCOL], maxMessageBytes: VOICE_LIMITS.frameBytes, binary: true });
    if (!websocket) return;
    sockets.add(websocket);
    websocket.on("close", () => sockets.delete(websocket));
    // Every refusal comes after the upgrade, as a message a browser can read.
    const refuse = (code: ErrorCode, message: string, voice?: VoiceRefusal) => {
      send(websocket, { type: "error", code, message, ...(voice ? { voice } : {}) });
      websocket.close(code === "invalid_input" ? closeCodes.protocolError : closeCodes.policy, message);
    };
    if (request.headers["sec-websocket-protocol"] && websocket.protocol !== VOICE_PROTOCOL) return refuse("invalid_input", "Select the workspace voice version 1 WebSocket subprotocol.");
    if (!own) return refuse("forbidden", "A page of another site cannot open the workspace's voice input.");
    if (!principal?.workspace) return refuse("unauthenticated", "Sign in to use voice input.");
    if (principal.kind !== "person" || !principal.scopes.includes("write")) return refuse("forbidden", "Voice input needs a person with write access.");
    if (!enabled) return refuse("not_enabled", "Your organization has turned AI models off.", "off");

    const abort = new AbortController();
    let session: Session | undefined;
    let speech: SpeechSession | undefined;
    let state: "waiting" | "opening" | "listening" | "ending" | "over" = "waiting";
    let bytes = 0;
    let listenedAt = 0;
    let ending: VoiceEnding | undefined;
    let limit = false;
    const early: Buffer[] = [];
    let earlyBytes = 0;
    const seconds = () => secondsOf(bytes, VOICE_AUDIO.sampleRate);
    let idle = setTimeout(() => fail("invalid_input", "No `start` came."), idleMs);
    const waitForAudio = () => { clearTimeout(idle); idle = setTimeout(() => fail("unavailable", "No audio arrived for a while, so voice input stopped."), idleMs); };

    /** Ends the session as failed, saying why, and keeps what the engine heard as usage. */
    function fail(code: ErrorCode, message: string, voice?: VoiceRefusal) {
      if (state === "over") return;
      state = "over";
      clearTimeout(idle);
      abort.abort();
      refuse(code, message, voice);
      void speech?.close("failed", seconds(), message);
      if (session) void end(session, "failed", seconds(), voice ?? code, speech);
    }

    async function complete(text: string, heard: number, reachedLimit: boolean, how?: VoiceEnding) {
      state = "over";
      clearTimeout(idle);
      try {
        await speech?.close(heard ? "done" : "cancelled", heard);
        if (session) await end(session, reachedLimit ? "limit" : how === "review" ? "reviewed" : "sent", heard, undefined, speech);
        send(websocket!, { type: "done", text, seconds: Math.round(heard * 10) / 10, ...(reachedLimit ? { limit: true } : {}) });
        websocket!.close(closeCodes.normal);
      } catch {
        refuse("unavailable", "The voice session could not be recorded.", "unavailable");
      }
    }

    function stop(how: VoiceEnding | undefined, reachedLimit = false) {
      if (state !== "listening") return;
      ending = how;
      limit = reachedLimit;
      clearTimeout(idle);
      if (!bytes) {
        // Nothing was said: there is nothing to ask the engine, and nothing to count.
        abort.abort();
        void complete("", 0, false, how);
        return;
      }
      state = "ending";
      speech!.end();
    }

    function hear(data: Buffer) {
      if (!data.byteLength) return;
      if (data.byteLength % 2) return fail("invalid_input", "A PCM frame needs complete 16-bit samples.");
      if (state === "opening") {
        earlyBytes += data.byteLength;
        if (earlyBytes > VOICE_LIMITS.startSeconds * VOICE_AUDIO.bytesPerSecond) {
          early.length = 0;
          return fail("invalid_input", "Too much audio arrived before the speech engine was ready.");
        }
        early.push(data);
        return;
      }
      if (state !== "listening") return;
      bytes += data.byteLength;
      if (!checkPace()) return;
      waitForAudio();
      const most = session!.maxSeconds * VOICE_AUDIO.bytesPerSecond;
      // What goes past the longest duration is not heard; the session ends, with what was said kept (VOI-004).
      const over = bytes - most;
      if (over >= 0) { if (over < data.byteLength) speech!.write(data.subarray(0, data.byteLength - over)); bytes = most; return stop(undefined, true); }
      speech!.write(data);
    }
    /** Audio cannot arrive much faster than it is spoken: a client that sends more is not a microphone. */
    function checkPace() {
      const elapsed = (now() - listenedAt) / 1000 + VOICE_LIMITS.startSeconds;
      if (bytes <= elapsed * VOICE_AUDIO.bytesPerSecond * VOICE_LIMITS.realTimeFactor) return true;
      fail("invalid_input", "Audio arrived faster than it can be spoken.");
      return false;
    }

    async function begin(ticket: string) {
      const found = tickets.get(ticket);
      // A ticket is redeemed once, in time, by the person it was made for, in the organization they asked in.
      if (!found || found.ended || found.expiresAt <= now() || found.user !== principal!.user.id || found.workspace !== principal!.workspace!.id || found.context.delegation?.grant !== principal!.via?.grant) {
        return fail("forbidden", "This voice input session cannot be opened: its ticket was used, ran out, or was made for someone else. Start again.");
      }
      if (listening(found.user) >= VOICE_LIMITS.sessions) {
        const refusal = tooMany();
        return fail(refusal.code, refusal.message, "too_many");
      }
      tickets.delete(ticket);
      delete found.ticket;
      session = found;
      session.open = true;
      // The session lasts as long as it runs: its end, not a clock, lets it go.
      session.expiresAt = Number.MAX_SAFE_INTEGER;
      state = "opening";
      listenedAt = now();
      try {
        const effective = await voiceChoices(configuration, session.context, session.purpose);
        if (!effective.engines.includes("server")) throw new VoiceRefused("policy", "Your organization has turned off server recognition.");
        session.maxSeconds = Math.min(session.maxSeconds, effective.maxSeconds);
        speech = await calls.speech(session.use.declaration.id, session.context, { language: session.language, ...(session.hints.length ? { hints: session.hints } : {}), signal: abort.signal });
      } catch (error) {
        const voice = refusalOf(error) ?? "unavailable";
        return fail(isWorkspaceError(error) ? error.code : "unavailable", error instanceof Error ? error.message : String(error), voice === "unavailable" ? "busy" : voice);
      }
      if (state !== "opening") { void speech.close("cancelled", 0); return; }
      // A streaming session ends when its connection's queue would end it, a little before.
      session.maxSeconds = Math.max(1, Math.min(session.maxSeconds, Math.floor(speech.timeoutMs / 1000) - 5));
      state = "listening";
      send(websocket!, { type: "ready", session: session.id });
      waitForAudio();
      bytes = 0;
      for (const data of early.splice(0)) hear(data);
      void listen(session, speech);
    }

    /** Passes on what the engine recognizes until it has said everything. */
    async function listen(current: Session, engine: SpeechSession) {
      const finals: string[] = [];
      try {
        for await (const event of engine.events) {
          if (state === "over") return;
          if (event.type === "final") finals[event.segment] = event.text;
          send(websocket!, event.type === "final"
            ? { type: "final", segment: event.segment, text: event.text, ...(event.start !== undefined ? { start: event.start } : {}), ...(event.end !== undefined ? { end: event.end } : {}) }
            : { type: "partial", segment: event.segment, text: event.text });
        }
        if (state === "over") return;
        if (state !== "ending") return fail("unavailable", "The speech engine ended the session.");
        await complete(joinTranscript(finals, current.language), seconds(), limit, ending);
      } catch (error) {
        const refusal = refusalOf(error);
        fail(isWorkspaceError(error) ? error.code : "unavailable", `The speech engine failed: ${error instanceof Error ? error.message : String(error)}`, refusal);
      }
    }

    websocket.on("binary", hear);
    websocket.on("message", (text) => {
      const read = readVoiceClientMessage(text);
      if ("problem" in read) return fail("invalid_input", read.problem);
      const { message } = read;
      if (message.type === "start") {
        if (state !== "waiting") return fail("invalid_input", "A session starts once.");
        clearTimeout(idle);
        void begin(message.ticket);
      } else if (message.type === "stop") {
        if (state === "opening") {
          // Stopped before the engine was ready: nothing was heard.
          abort.abort();
          void complete("", 0, false, message.ending);
        } else stop(message.ending ?? "send");
      } else if (state !== "over") {
        // Cancel: nothing more is sent, and what still arrives from the engine is dropped (VOI-005).
        state = "over";
        clearTimeout(idle);
        abort.abort();
        websocket.close(closeCodes.normal);
        void speech?.close("cancelled", seconds());
        if (session) void end(session, "cancelled", seconds(), undefined, speech);
      }
    });
    websocket.on("close", () => {
      clearTimeout(idle);
      if (state === "over") return;
      // The connection was lost in the middle: the engine is let go, and the audit says so (VAT-08).
      state = "over";
      abort.abort();
      void speech?.close("cancelled", seconds(), "The connection was lost.");
      if (session) void end(session, "failed", seconds(), "connection_lost", speech);
    });
  }

  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((request.url ?? "").split("?")[0] !== VOICE_ROUTE) return;
    open(request, socket, head).catch((error: unknown) => { app.log.error(error); socket.destroy(); });
  });

  const refused = (error: unknown) => {
    if (!isWorkspaceError(error)) throw error;
    return { status: statusOf[error.code], body: error.toBody() };
  };
  const channelOf = (request: { headers: IncomingMessage["headers"] }): ExecutionContext["channel"] => request.headers.authorization ? "http" : "page";
  const tags = ["models"];

  app.post(VOICE_SESSIONS_ROUTE, {
    preHandler: allow("write"),
    schema: {
      summary: "Start a voice input session", tags, body: voiceSessionRequestSchema, response: { 200: voiceSessionStartSchema, default: { type: "object", additionalProperties: true } },
      description: `Makes every check of a voice input session (the use, the engines allowed, the policy, the budget, at most ${VOICE_LIMITS.sessions} sessions for one person) and answers with the engine to use: the server's, with a ticket to redeem on the WebSocket ${VOICE_ROUTE} within ${VOICE_LIMITS.ticketSeconds} s, or the device's own. A refusal carries which of the reasons it is in detail.voice. The protocol is platform/core/src/voice.ts. For the page and the apps a person uses; not offered to programs over MCP.`,
    },
  }, async (request, reply) => {
    try {
      return await start(request.principal!, request.body as VoiceSessionRequest, channelOf(request), request.id);
    } catch (error) {
      const { status, body } = refused(error);
      return reply.code(status).send(body);
    }
  });

  app.post(`${VOICE_SESSIONS_ROUTE}/:session/end`, {
    preHandler: allow("write"),
    // An outcome, a number and a code: nothing the size of a recording or a transcript is read here at all.
    bodyLimit: 1024,
    schema: {
      summary: "Report how a session on the device ended", tags, body: voiceSessionEndSchema,
      params: { type: "object", required: ["session"], properties: { session: { type: "string" } } },
      description: "For a session whose engine is the person's device: how it ended and how long it lasted, for the audit. Never the audio or the words.",
    },
  }, async (request, reply) => {
    const session = sessions.get((request.params as { session: string }).session);
    const principal = request.principal!;
    if (!session || session.engine === "server" || session.user !== principal.user.id || session.workspace !== principal.workspace!.id || principal.kind !== "person" || session.context.delegation?.grant !== principal.via?.grant) {
      return reply.code(404).send({ code: "not_found", message: "There is no such voice input session of yours on a device." });
    }
    const { outcome, seconds, error } = request.body as VoiceSessionEnd;
    // The device says how long it listened; the server knows how long the session was open and how long it may be,
    // and the audit holds no more than either.
    const open = Math.max(0, (now() - session.startedAt) / 1000);
    await end(session, outcome, Math.min(seconds, session.maxSeconds, open), error);
    return { ended: session.id };
  });

  app.get(VOICE_ROUTE, {
    schema: {
      summary: "The audio of a voice input session", tags,
      description: `A WebSocket (subprotocol ${VOICE_PROTOCOL}): the client redeems its ticket with a start message, sends 16-bit PCM at ${VOICE_AUDIO.sampleRate} Hz as binary messages, and receives partial and final text. The messages are in platform/core/src/voice.ts. Without an upgrade the answer is 426.`,
    },
  }, async (_request, reply) => reply.code(426).header("Upgrade", "websocket").send({ code: "invalid_input", message: "Open this address as a WebSocket." }));

  // A whole recording, for a client that cannot keep a WebSocket open: the same checks and limits, the text at once.
  void app.register(async (scope) => {
    const bodyLimit = VOICE_LIMITS.reportedSeconds * VOICE_AUDIO.bytesPerSecond + 1024;
    scope.addContentTypeParser(/^audio\//, { parseAs: "buffer", bodyLimit }, (_request, body, done) => done(null, body));
    scope.post(VOICE_TRANSCRIPTIONS_ROUTE, {
      bodyLimit,
      onRequest: [allow("write"), async (request, reply) => {
        // This runs before Fastify parses or buffers the recording. A malformed flag cannot authorize an upload.
        const { encrypted } = request.query as { encrypted?: string };
        if (encrypted === undefined || encrypted === "false") return;
        const error = encrypted === "true" ? new VoiceRefused("device_only", "An end-to-end encrypted conversation may be recognized only on the device.")
          : new WorkspaceError("invalid_input", "The encrypted flag must be true or false.");
        const { status, body } = refused(error);
        return reply.code(status).send(body);
      }],
      schema: {
        summary: "Turn a whole recording into text", tags,
        querystring: {
          type: "object", required: ["use"], additionalProperties: false,
          properties: {
            use: (voiceSessionRequestSchema.properties as Record<string, object>).use, language: (voiceSessionRequestSchema.properties as Record<string, object>).language,
            encrypted: { type: "boolean" },
            hints: { type: "string", maxLength: 2000, description: "Names and terms likely to be said, separated by commas." },
            purpose: (voiceSessionRequestSchema.properties as Record<string, object>).purpose, ending: { enum: [...voiceEndings] },
          },
        },
        response: { default: { type: "object", additionalProperties: true }, 200: { type: "object", required: ["text", "seconds", "language"], properties: { text: { type: "string" }, seconds: { type: "number" }, language: { type: "string" } } } },
        description: `The audio is the body: a WAV file of 16-bit PCM (audio/wav) or the samples alone (audio/L16;rate=${VOICE_AUDIO.sampleRate}). Subject to the checks and limits of a session; the text comes with the answer.`,
      },
    }, async (request, reply) => {
      const query = request.query as { use: string; language?: string; hints?: string; purpose?: "input" | "message"; ending?: VoiceEnding; encrypted?: boolean };
      const mediaType = String(request.headers["content-type"] ?? "");
      let session: Session | undefined;
      let selected: Pick<SpeechSession, "connection" | "model"> | undefined;
      try {
        if (!Buffer.isBuffer(request.body) || !request.body.byteLength) throw new WorkspaceError("invalid_input", "The recording is the body, as audio/wav or audio/L16.");
        const hints = (query.hints ?? "").split(",").map((hint) => hint.trim()).filter(Boolean).slice(0, VOICE_LIMITS.hints);
        const reserved = await reserve(request.principal!, { use: query.use, language: query.language, purpose: query.purpose }, channelOf(request), request.id, true);
        session = reserved.session;
        const answer = await calls.recording({ use: query.use, audio: { bytes: request.body, mediaType }, language: session.language, ...(hints.length ? { hints } : {}), priority: "interactive" }, session.context, session.maxSeconds, model => { selected = model; });
        const seconds = answer.seconds ?? 0;
        await end(session, query.ending === "review" ? "reviewed" : "sent", seconds, undefined, selected);
        return { text: answer.text.trim(), seconds: Math.round(seconds * 10) / 10, language: session.language };
      } catch (error) {
        if (session && !session.ended) await end(session, "failed", 0, isWorkspaceError(error) ? error.code : "unavailable", selected);
        const { status, body } = refused(error);
        return reply.code(status).send(body);
      }
    });
  });

  const base = { version: 1, module: "models", execution: "inline", openWorld: false } as const;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const person = (context: ExecutionContext) => placesOf(context.workspace, context.actor.id);
  const settable = { ending: voiceKeys.ending, silenceSeconds: voiceKeys.silence, language: voiceKeys.language, engine: voiceKeys.engine, shortcut: voiceKeys.shortcut } as const;

  const capabilities = [
    capability<Pick<VoiceSessionRequest, "use" | "encrypted" | "recognizers">>({
      ...base, id: "models.voice.get", kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.preference" }],
      leftOut: { automation: "Not a step of flows: it says what a person's microphone would do in a composer, which a flow has none of." },
      description: "What voice input is for the caller in one use (such as copilot.voice): whether it can run and, if not, why (turned off, no engine, the policy, the budget), the engine a session would take, the engines the organization allows, and the caller's language, ending and silence in effect. Starting a session is not a capability: a program cannot listen for a person.",
      input: {
        type: "object", required: ["use"], additionalProperties: false,
        properties: {
          use: { type: "string", description: "The use, as its module declared it." }, encrypted: { type: "boolean", description: "For an end-to-end encrypted conversation, where only the device may listen." },
          recognizers: { type: "array", uniqueItems: true, items: { enum: ["device", "vendor"] }, description: "The recognizers the caller's device has; without them only the server's engines count." },
        },
      },
      output: voiceStateSchema,
    }, (input, context) => state(context, input)),

    capability<{ use: string; ending?: VoiceEnding | null; silenceSeconds?: number | null; language?: string | null; engine?: VoiceEngine | null; shortcut?: string | null }>({
      ...base, id: "models.voice.set", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli"], requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "models.preference" }],
      leftOut: { automation: "Not a step of flows: these are a person's own choices for their microphone." },
      description: "Sets the caller's own choices for voice input: what finishing does (send or review), the seconds of silence that end it (0: never), the language spoken, the engine preferred among those allowed, and the push-to-talk shortcut (for example AltRight, Alt+Space, or off). null takes the default or organization value again. Refused where the organization locked the choice. Answers what models.voice.get would.",
      input: {
        type: "object", required: ["use"], additionalProperties: false,
        properties: {
          use: { type: "string" }, ending: { enum: [...voiceEndings, null] }, silenceSeconds: { type: ["integer", "null"], minimum: 0, maximum: 10 },
          language: { type: ["string", "null"], maxLength: 35 }, engine: { enum: ["server", "device", "vendor", null] },
          shortcut: { type: ["string", "null"], maxLength: 48 },
        },
      },
      output: voiceStateSchema,
    }, async (input, context) => {
      declared(input.use);
      const at = person(context);
      const changes = [];
      for (const [field, key] of Object.entries(settable) as [keyof typeof settable, string][]) {
        const value = input[field];
        if (value === undefined) continue;
        const own = await configuration.stored(key, "user", at);
        changes.push({ key, ...(value === null ? {} : { value }), expectedVersion: own.version, actor: context.actor.id });
      }
      await configuration.changeMany("user", at, changes, context);
      return state(context, { use: input.use });
    }),
  ];

  // Sessions end before the HTTP server closes, which waits for every connection.
  app.addHook("preClose", async () => { await close(); });
  async function close() {
    clearInterval(sweeping);
    for (const websocket of sockets) websocket.close(closeCodes.goingAway, "The server is going away.");
    const until = Date.now() + 1_000;
    while (sockets.size && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    for (const websocket of sockets) websocket.terminate();
    await Promise.allSettled([...sessions.values()].map(session => end(session, "cancelled", 0)));
    await Promise.allSettled(pendingAudits);
  }

  return { capabilities, close };
}
