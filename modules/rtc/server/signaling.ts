import type { IncomingMessage } from "node:http";
import { lectureFileTitle } from "@open-workspace/core/call-presentation";
import { addressedTask } from "@open-workspace/core/wake-name";
import type { CallLiveMessage, Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { CallCaptionTranslator } from "@open-workspace/server-core/call-agents";
import type { Duplex } from "node:stream";
import { Ajv, type ValidateFunction } from "ajv";
import {
  SIGNALING_LIMITS, SIGNALING_ROUTE, signalingEnvelopeSchema, signalingMethods, signalingPayloadSchemas, signalingProtocols, signalingVersionOf,
  type SignalingChange, type SignalingError, type SignalingMethod, type SignalingPayloads, type SignalingRequest, type SignalingServerMessage,
} from "@open-workspace/core/call-signaling";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { RtcPermissions } from "@open-workspace/server-core/call-permissions";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerContext } from "@open-workspace/server-core/module";
import { isAllowedOrigin, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { acceptWebSocket, closeCodes, type WebSocketConnection } from "@open-workspace/server-core/websocket";
import { SignalingFailure, type CallMedia, type CallMediaState, type MediaSession } from "./media.ts";
import type { Captions } from "./captions.ts";
import type { CaptionPreferenceRecord } from "./repository.ts";

/*
 * The signaling gateway (R3; platform/core/src/call-signaling.ts; RTC-021, RTC-023, RTC-029, RTC-030, RTC-034): the
 * one way a client reaches a call's media. It never hands a client the media service, its address or its handles.
 *
 * - The connection is the caller's: its cookie or bearer token is read when it is accepted, as on every other way
 *   in. The session is the grant's: `session.open` consumes a join grant, which the permission service checks against
 *   that caller, the call, the endpoint, the policy, the media epoch and the endpoint's connection epoch, once. After
 *   that the session's call, endpoint and participant are fixed, and a request that names another is refused.
 * - What a client may send is bounded before it is looked at: the size by the WebSocket, the rate by a token bucket,
 *   the shape by a schema, the version and the method by name. A refusal is an answer, and changes nothing.
 * - Requests of one connection are done one after another, in the order they came: media is negotiated in an order,
 *   and the order a client sent is the one it means. A `requestId` seen before is answered with its first answer.
 * - What changes in the call reaches every session from the database, not from memory: a watcher per call reads the
 *   call's media version and tells each session what changed since the version it has. A change made by this process
 *   is told at once; one made by another is found on the next look, a second later at most. The same look ends the
 *   session of an endpoint that left, was removed, or was superseded by a newer connection (RTC-025, RTC-034).
 * - A connection that drops closes nothing: media does not stop because signaling did (RTC-034). The endpoint is told
 *   `reconnecting` to the others (`dropped`), and keeps its place for the grace period; joining again in time makes
 *   it `connected`, staying away longer makes it leave (R4).
 */

interface Session extends MediaSession {
  websocket: WebSocketConnection;
  mediaEpoch: number;
  mediaVersion: number;
  revision: number;
  /** The producers this client was told of, so that a later change of one is told as a change. */
  known: Set<string>;
  /** The revision of each agent's state this client was told, by its appointment: a newer one is told as a live message. */
  agents: Map<string, number>;
  /** Serialized listening state last told to this client: a change is sent as a live message (AGH-111). */
  listening?: string;
}
interface Watch {
  workspace: string; call: string; sessions: Map<string, Session>; timer: NodeJS.Timeout; looking?: Promise<void>; again: boolean;
  /** The participants who read captions, as the last look read them (MA2): only their sessions are sent captions. */
  readers?: Set<string>;
  listening?: CallMediaState["listening"];
  /** Admitted participants' live translation and spoken interpretation preferences (MA11). */
  preferences?: Map<string, CaptionPreferenceRecord>;
}

export interface SignalingOptions {
  media: CallMedia;
  permissions: RtcPermissions;
  configuration: ConfigurationService;
  watchMs?: number;
  /** A session's connection dropped without `session.leave`, while this server goes on running. */
  dropped?(session: MediaSession): Promise<void>;
  /** Captions (MA2, MA11): who reads them, each participant's translation preference, and live caption events. */
  captions?: Pick<Captions, "readers" | "preferences" | "listen">;
  /** Optional live caption translator and spoken interpreter registered by Meet (MA11). */
  translator?(): CallCaptionTranslator | undefined;
}
export function serveSignaling(server: ServerContext, options: SignalingOptions) {
  const { app, http, config, identify, isOn } = server;
  const { media, permissions, configuration, watchMs = 1000 } = options;
  const ajv = new Ajv({ allErrors: false, allowUnionTypes: true });
  const envelope = ajv.compile(signalingEnvelopeSchema);
  const payloads = Object.fromEntries(signalingMethods.map((method) => [method, ajv.compile(signalingPayloadSchemas[method])])) as Record<SignalingMethod, ValidateFunction>;
  const page = config.url && URL.canParse(config.url) ? new URL(config.url).origin : undefined;
  const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const sockets = new Set<WebSocketConnection>();
  const watches = new Map<string, Watch>();
  const protocols = signalingProtocols.map(entry => entry.protocol);
  const versionOf = (websocket: WebSocketConnection) => signalingVersionOf(websocket.protocol);

  const say = (websocket: WebSocketConnection, message: SignalingServerMessage) => websocket.send(JSON.stringify(message));
  function end(websocket: WebSocketConnection, error: SignalingError, code: number = closeCodes.policy) {
    say(websocket, { version: versionOf(websocket), event: "closed", error });
    websocket.close(code, error.message);
  }
  const errorOf = (error: unknown): SignalingError => {
    if (error instanceof SignalingFailure) return error.toError();
    if (isWorkspaceError(error)) return { code: error.code, message: error.message };
    app.log.error(error, "A signaling request failed");
    return { code: "internal", message: "The server could not do this." };
  };

  /** Looks at a call once and tells each of its sessions what it has not been told. */
  async function look(watch: Watch) {
    // A session joining during the read can be newer than the returned endpoint list.
    const sessions = [...watch.sessions.values()];
    let state: CallMediaState;
    try { state = await media.state(watch.workspace, watch.call); } catch (error) { app.log.error(error, "Reading a call's media state failed"); return; }
    if (options.captions) {
      try {
        watch.readers = await options.captions.readers(watch.workspace, watch.call);
        watch.preferences = await options.captions.preferences(watch.workspace, watch.call);
      } catch (error) { app.log.error(error, "Reading who reads a call's captions failed"); }
    }
    watch.listening = state.listening;
    const listeningKey = JSON.stringify(state.listening);
    const oldest = sessions.reduce((version, session) =>
      session.mediaEpoch === state.mediaEpoch ? Math.min(version, session.mediaVersion) : version, state.mediaVersion);
    let changed: Awaited<ReturnType<typeof media.changesAfter>> | undefined;
    if (!state.over && oldest < state.mediaVersion) {
      try { changed = await media.changesAfter(watch.workspace, watch.call, oldest, state); }
      catch (error) { app.log.error(error, "Reading a call's media changes failed"); }
    }
    for (const session of sessions) {
      if (watch.sessions.get(session.endpoint) !== session) continue;
      if (!session.websocket.open) { leave(session); continue; }
      if (state.over) { leave(session); end(session.websocket, { code: "not_found", reason: "stale_session", message: "This call is over." }, closeCodes.normal); continue; }
      if (state.endpoints.get(session.endpoint) !== session.connectionEpoch) {
        leave(session);
        end(session.websocket, { code: "forbidden", reason: "stale_session", message: "A newer session of this device took over, or it left the call." });
        continue;
      }
      const changes: SignalingChange[] = [];
      if (state.mediaEpoch !== session.mediaEpoch) {
        // The new room has to be there before a client is sent to negotiate in it.
        if (!state.ready) continue;
        session.mediaEpoch = state.mediaEpoch;
        session.mediaVersion = state.mediaVersion;
        session.known.clear();
        changes.push({ type: "media.epoch", mediaEpoch: state.mediaEpoch, reason: "placed_again" });
      } else if (state.mediaVersion > session.mediaVersion) {
        if (!changed) continue;
        changes.push(...changed(session.endpoint, session.mediaVersion, session.known));
        session.mediaVersion = state.mediaVersion;
      }
      if (state.revision !== session.revision) { session.revision = state.revision; changes.push({ type: "call.changed" }); }
      if (changes.length) say(session.websocket, { version: versionOf(session.websocket), event: "changes", callId: session.call, mediaEpoch: session.mediaEpoch, mediaVersion: session.mediaVersion, changes });
      // An agent's state is a live message (docs/design/agent-host.md, section 7): a hint, read from the rows, so that it
      // reaches the sessions of every machine within a look and a client that connects later is told where each stands.
      const live: CallLiveMessage[] = [];
      for (const agent of state.agents) {
        if (session.agents.get(agent.delegation) === agent.revision) continue;
        session.agents.set(agent.delegation, agent.revision);
        live.push({ type: "agent.state", participant: agent.participant, state: agent.state, ...(agent.utterance !== undefined && { utterance: agent.utterance }), ...(agent.blocked !== undefined && { blocked: agent.blocked }) });
      }
      for (const delegation of [...session.agents.keys()]) if (!state.agents.some((agent) => agent.delegation === delegation)) session.agents.delete(delegation);
      if (session.listening !== listeningKey) {
        session.listening = listeningKey;
        live.push({ type: "listening", listening: state.listening });
      }
      if (live.length) session.websocket.send(JSON.stringify({ version: versionOf(session.websocket), event: "live", callId: session.call, messages: live } satisfies SignalingLive));
    }
  }
  /** One look at a time per call; a change that comes while one runs causes another right after it. */
  function wake(watch: Watch) {
    if (watch.looking) { watch.again = true; return; }
    watch.looking = look(watch).finally(() => {
      watch.looking = undefined;
      if (watch.again && watch.sessions.size) { watch.again = false; wake(watch); }
    });
  }
  const keyOf = (workspace: string, call: string) => JSON.stringify([workspace, call]);
  function enter(session: Session) {
    const key = keyOf(session.workspace, session.call);
    let watch = watches.get(key);
    if (!watch) {
      const made: Watch = { workspace: session.workspace, call: session.call, sessions: new Map(), again: false, timer: setInterval(() => wake(made), watchMs) };
      made.timer.unref();
      watches.set(key, watch = made);
    }
    // An endpoint has one session in a process: the newer connection ends the older (RTC-034).
    const other = watch.sessions.get(session.endpoint);
    watch.sessions.set(session.endpoint, session);
    if (other) {
      end(other.websocket, { code: "forbidden", reason: "stale_session", message: "A newer session of this device took over." });
    }
  }
  function leave(session: Session) {
    const key = keyOf(session.workspace, session.call), watch = watches.get(key);
    if (watch?.sessions.get(session.endpoint) !== session) return;
    watch.sessions.delete(session.endpoint);
    if (watch.sessions.size) return;
    clearInterval(watch.timer);
    watches.delete(key);
  }
  const stopListening = media.onChange((workspace, call) => { const watch = watches.get(keyOf(workspace, call)); if (watch) wake(watch); });
  const sendLive = (session: Session, messages: CallLiveMessage[]) => {
    if (!session.websocket.open) return;
    session.websocket.send(JSON.stringify({ version: versionOf(session.websocket), event: "live", callId: session.call, messages } satisfies SignalingLive));
  };

  /**
   * Delivers a final caption with per-listener translation and optional private spoken interpretation (MA11;
   * AGH-195 to AGH-197): each unique target language is translated and synthesized at most once per caption.
   */
  async function deliverFinalCaption(watch: Watch, caption: Caption) {
    // Wait for every in-flight and queued preference/reader refresh so recent captions/language switches apply immediately.
    while (watch.looking || watch.again) {
      if (watch.looking) await watch.looking.catch(() => undefined);
      else { watch.again = false; wake(watch); }
    }
    if (!watch.readers || !watch.preferences) {
      if (options.captions) {
        try {
          watch.readers = await options.captions.readers(watch.workspace, watch.call);
          watch.preferences = await options.captions.preferences(watch.workspace, watch.call);
        } catch (error) { app.log.error(error, "Reading caption preferences failed"); }
      }
    }
    const captionByLang = new Map<string, Session[]>();
    const interpretByLang = new Map<string, Session[]>();
    const originalOnly: Session[] = [];

    for (const session of watch.sessions.values()) {
      if (!session.websocket.open) continue;
      // File lookup is private to the original speaker even when the caption itself is translated or off.
      if (!caption.byAgent && session.participant === caption.participant) {
        for (const agent of watch.listening ?? []) {
          if (!agent.name || agent.by !== session.context.actor.id) continue;
          // Listening names are participant labels (agentLabel), including the owner's attribution.
          const wakeName = agent.name.split(" · ", 1)[0];
          const title = lectureFileTitle(addressedTask(wakeName, caption.text) ?? "");
          if (title) sendLive(session, [{ type: "lecture.pick", request: caption.id, agent: agent.participant, title }]);
        }
      }
      const isReader = Boolean(watch.readers?.has(session.participant));
      const pref = watch.preferences?.get(session.participant);
      const targetLang = pref?.language;
      if (isReader) {
        if (targetLang) {
          const list = captionByLang.get(targetLang) ?? [];
          list.push(session);
          captionByLang.set(targetLang, list);
        } else {
          originalOnly.push(session);
        }
      }
      if (pref?.interpretation && targetLang && (session.participant !== caption.participant || caption.byAgent === true)) {
        const list = interpretByLang.get(targetLang) ?? [];
        list.push(session);
        interpretByLang.set(targetLang, list);
      }
    }

    // Readers who want original captions receive the caption immediately with zero translation overhead (HAT-68).
    for (const session of originalOnly) sendLive(session, [{ type: "caption", caption }]);

    const languages = new Set<string>([...captionByLang.keys(), ...interpretByLang.keys()]);
    if (!languages.size) return;
    const translator = options.translator?.();

    await Promise.all([...languages].map(async (targetLang) => {
      const readers = captionByLang.get(targetLang) ?? [];
      const interpreters = interpretByLang.get(targetLang) ?? [];
      let translatedCaption: Caption = caption;
      if (translator) {
        try {
          const translation = await translator.translateCaption(watch.workspace, watch.call, caption, targetLang);
          if (translation) translatedCaption = { ...caption, translation };
        } catch (error) {
          app.log.warn(error, `Live caption translation to ${targetLang} failed; falling back to original caption`);
        }
      }
      for (const session of readers) {
        if (!watch.readers?.has(session.participant)) continue;
        if (watch.preferences?.get(session.participant)?.language !== targetLang) continue;
        sendLive(session, [{ type: "caption", caption: translatedCaption }]);
      }
      // Skip automatic spoken interpretation when the caption is already in the listener's target language to avoid a live TTS echo.
      if (interpreters.length && translator && translatedCaption.translation) {
        try {
          const interpretation = await translator.interpretCaption(watch.workspace, watch.call, translatedCaption, targetLang);
          if (interpretation) {
            for (const session of interpreters) {
              const latest = watch.preferences?.get(session.participant);
              if (!latest?.interpretation || latest.language !== targetLang) continue;
              sendLive(session, [{ type: "interpretation", interpretation }]);
            }
          }
        } catch (error) {
          app.log.warn(error, `Live spoken interpretation to ${targetLang} failed`);
        }
      }
    }));
  }

  // A caption goes only to the sessions of those who read captions (and spoken interpretation only to listeners who
  // turned it on), as the last look read them; a change of readers or translation preferences wakes the watch at once.
  const stopCaptions = options.captions?.listen((message) => {
    const watch = watches.get(keyOf(message.workspace, message.call));
    if (!watch) return;
    if (message.type === "readers") return wake(watch);
    if (message.type === "sources") {
      for (const session of watch.sessions.values()) {
        if (!session.websocket.open) continue;
        sendLive(session, [{ type: "sources.updated", answer: message.answer, at: message.at }]);
      }
      return;
    }
    if (!message.caption.final) {
      for (const session of watch.sessions.values()) {
        if (!watch.readers?.has(session.participant) || !session.websocket.open) continue;
        sendLive(session, [{ type: "caption", caption: message.caption }]);
      }
      return;
    }
    void deliverFinalCaption(watch, message.caption).catch((error) => app.log.error(error, "Delivering translated live caption failed"));
  });

  async function open(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const own = isAllowedOrigin(request, page, trustedProxy);
    const principal = own ? await identify(request).catch((error: unknown) => { app.log.error(error); return undefined; }) : undefined;
    const enabled = principal?.workspace && await isOn(principal.workspace.id);
    const burst = (await configuration.value<number>("rtc.signalingBurst")) ?? SIGNALING_LIMITS.burst;
    const perSecond = (await configuration.value<number>("rtc.signalingPerSecond")) ?? SIGNALING_LIMITS.perSecond;
    if (socket.destroyed) return;
    const websocket = acceptWebSocket(request, socket, head, { protocols, maxMessageBytes: SIGNALING_LIMITS.messageBytes });
    if (!websocket) return;
    sockets.add(websocket);
    websocket.on("close", () => sockets.delete(websocket));
    // Every refusal comes after the upgrade, as a message a browser can read.
    if (request.headers["sec-websocket-protocol"] && !websocket.protocol) {
      return end(websocket, { code: "unsupported", reason: "unsupported_version", message: `Supported signaling protocols: ${protocols.join(", ")}.` }, closeCodes.protocolError);
    }
    const version = versionOf(websocket);
    if (!own) return end(websocket, { code: "forbidden", message: "A page of another site cannot open a call's signaling." });
    if (!principal?.workspace) return end(websocket, { code: "unauthenticated", message: "Sign in to join a call." });
    if (!enabled) return end(websocket, { code: "not_enabled", message: "Your organization has turned calls off." });
    // The subject is fixed here, from the verified caller, and no message changes it (RTC-021, RTC-029).
    const context = contextFor(principal, request.headers.authorization ? "http" : "page");

    let session: Session | undefined;
    /** Whether the session ended by its own `session.leave`, or was ended by the server: then nothing dropped. */
    let departed = false;
    let tokens = burst, filled = Date.now(), refusedInARow = 0;
    const answers = new Map<string, string>();
    let queue: Promise<void> = Promise.resolve();
    const unopened = setTimeout(() => { if (!session) end(websocket, { code: "invalid_input", reason: "out_of_order", message: "No session.open came." }); }, SIGNALING_LIMITS.openSeconds * 1000);
    unopened.unref();

    function answer(message: Partial<SignalingRequest>, body: { result?: unknown; error?: SignalingError }, keep = true) {
      const text = JSON.stringify({ version, requestId: typeof message.requestId === "string" ? message.requestId.slice(0, SIGNALING_LIMITS.idBytes) : "",
        ...(typeof message.operationId === "string" ? { operationId: message.operationId } : {}), ...(session ? { callId: session.call, endpointId: session.endpoint, mediaEpoch: session.mediaEpoch } : {}),
        ...(typeof message.method === "string" ? { method: message.method } : {}), ...body });
      if (keep && typeof message.requestId === "string") {
        answers.set(message.requestId, text);
        if (answers.size > SIGNALING_LIMITS.answers) answers.delete(answers.keys().next().value!);
      }
      websocket!.send(text);
    }
    const refuse = (message: Partial<SignalingRequest>, error: SignalingError, keep = true) => answer(message, { error }, keep);

    async function run(message: SignalingRequest): Promise<unknown> {
      if (message.method === "session.open") {
        if (session) throw new SignalingFailure("conflict", "This connection has its session already.", "out_of_order");
        const { grant, resume } = message.payload as SignalingPayloads["session.open"]["request"];
        // The grant is checked against the caller of this connection, the call, the endpoint, the policy and both epochs, and is used up.
        const claims = await permissions.consume(context, message.callId, message.endpointId, grant);
        const member = await permissions.check(context, message.callId, "call.join");
        const opened: MediaSession = { context, workspace: context.workspace, call: message.callId, endpoint: message.endpointId, participant: claims.participant, connectionEpoch: claims.connectionEpoch ?? 0 };
        const snapshot = await media.open(opened, member, resume === true);
        session = { ...opened, websocket: websocket!, mediaEpoch: snapshot.mediaEpoch, mediaVersion: snapshot.mediaVersion, revision: snapshot.call.revision, known: new Set(snapshot.producers.map((producer) => producer.id)), agents: new Map(), listening: JSON.stringify(snapshot.call.listening ?? []) };
        clearTimeout(unopened);
        if (websocket!.open) enter(session);
        else await options.dropped?.(session); // The transport closed while the grant and media snapshot were being checked.
        return version === 2 ? { ...snapshot, signalingVersion: version } : snapshot;
      }
      if (!session) throw new SignalingFailure("conflict", "Open the session first.", "out_of_order");
      // A session acts for its own call and endpoint, whatever a message says (RTC-029).
      if (message.callId !== session.call || message.endpointId !== session.endpoint) throw new SignalingFailure("forbidden", "A session acts for the call and the device it was opened for.");
      const { mediaEpoch: epoch, operationId } = message;
      switch (message.method) {
        case "session.sync": {
          const { since } = message.payload as SignalingPayloads["session.sync"]["request"];
          const state = await media.state(session.workspace, session.call);
          if (state.over) throw new SignalingFailure("not_found", "This call is over.", "stale_session");
          if (state.endpoints.get(session.endpoint) !== session.connectionEpoch)
            throw new SignalingFailure("forbidden", "This device left or opened a newer session.", "stale_session");
          if (since !== undefined && state.mediaEpoch === epoch && since <= state.mediaVersion) {
            const changed = await media.changesAfter(session.workspace, session.call, since, state);
            const changes = changed(session.endpoint, since, session.known);
            session.mediaVersion = Math.max(session.mediaVersion, state.mediaVersion);
            return { changes, mediaEpoch: state.mediaEpoch, mediaVersion: state.mediaVersion };
          }
          const snapshot = await media.snapshot(session, await permissions.check(context, session.call, "call.join"));
          Object.assign(session, { mediaEpoch: snapshot.mediaEpoch, mediaVersion: snapshot.mediaVersion, revision: snapshot.call.revision, known: new Set(snapshot.producers.map((producer) => producer.id)) });
          return { snapshot, mediaEpoch: snapshot.mediaEpoch, mediaVersion: snapshot.mediaVersion };
        }
        case "session.leave": await media.leave(session); return { left: true };
        case "transport.create": {
          const { direction, rtpCapabilities } = message.payload as SignalingPayloads["transport.create"]["request"];
          return { transport: await media.createTransport(session, epoch, operationId, direction, rtpCapabilities) };
        }
        case "transport.connect": {
          const { transport, dtlsParameters } = message.payload as SignalingPayloads["transport.connect"]["request"];
          await media.connectTransport(session, epoch, transport, dtlsParameters);
          return { connected: true };
        }
        case "transport.restartIce": return media.restartIce(session, epoch, (message.payload as { transport: string }).transport);
        case "producer.create": return { producer: await media.produce(session, epoch, operationId, message.payload as SignalingPayloads["producer.create"]["request"]) };
        case "producer.pause": await media.pauseProducer(session, epoch, (message.payload as { producer: string }).producer); return { paused: true };
        case "producer.resume": await media.resumeProducer(session, epoch, (message.payload as { producer: string }).producer); return { paused: false };
        case "producer.close": await media.closeProducer(session, epoch, (message.payload as { producer: string }).producer); return { closed: true };
        case "consumer.create": return { consumer: await media.consume(session, epoch, operationId, message.payload as SignalingPayloads["consumer.create"]["request"]) };
        case "consumer.resume": await media.resumeConsumer(session, epoch, (message.payload as { consumer: string }).consumer); return { paused: false };
        case "consumer.close": await media.closeConsumer(session, epoch, (message.payload as { consumer: string }).consumer); return { closed: true };
      }
    }

    websocket.on("message", (text) => {
      // The bucket fills by the clock; an empty one refuses, and a client that keeps on is cut off.
      const at = Date.now();
      tokens = Math.min(burst, tokens + (at - filled) / 1000 * perSecond);
      filled = at;
      let message: Partial<SignalingRequest>;
      try { message = JSON.parse(text) as Partial<SignalingRequest>; } catch { message = {}; }
      if (!message || typeof message !== "object" || Array.isArray(message)) message = {};
      if (tokens < 1) {
        if (++refusedInARow > burst) return end(websocket, { code: "rate_limited", message: "This connection sent too many requests." });
        return refuse(message, { code: "rate_limited", message: "Too many requests at once. Wait a moment.", retryable: true }, false);
      }
      tokens -= 1;
      refusedInARow = 0;
      if (!envelope(message)) return refuse(message, { code: "invalid_input", reason: "invalid_message", message: "A request carries version, requestId, operationId, callId, endpointId, mediaEpoch, method and payload." }, false);
      const request = message as SignalingRequest;
      if (request.version !== version) return refuse(request, { code: "unsupported", reason: "unsupported_version", message: `This connection uses signaling version ${version}.` }, false);
      // An unknown method is refused by name, never guessed at (RTC-029).
      if (!(signalingMethods as readonly string[]).includes(request.method)) return refuse(request, { code: "unsupported", reason: "unknown_method", message: `There is no method ${String(request.method).slice(0, 64)} in version ${version}.` }, false);
      if (!payloads[request.method](request.payload)) return refuse(request, { code: "invalid_input", reason: "invalid_message", message: `The payload of ${request.method} is not as its schema says.` }, false);
      // The same request again is answered as it was, and done once (RTC-029).
      const before = answers.get(request.requestId);
      if (before) return void websocket.send(before);
      answers.set(request.requestId, "");
      queue = queue.then(async () => {
        const repeated = answers.get(request.requestId);
        if (repeated) return void websocket.send(repeated);
        if (!websocket.open) return;
        try {
          answer(request, { result: await run(request) });
        } catch (error) {
          const refused = errorOf(error);
          refuse(request, refused);
          if (refused.reason === "stale_session") { departed = true; if (session) leave(session); end(websocket, refused); }
        }
        if (request.method === "session.leave" && session) { departed = true; leave(session); websocket.close(closeCodes.normal); }
      });
    });
    websocket.on("close", () => {
      clearTimeout(unopened);
      if (!session) return;
      leave(session);
      // A connection that dropped, not one that left or that the server ended: the others see the device reconnecting.
      if (!departed && !closed && options.dropped) void options.dropped(session).catch((error: unknown) => app.log.error(error, "Marking a device as reconnecting failed"));
    });
  }

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((request.url ?? "").split("?")[0] !== SIGNALING_ROUTE) return;
    open(request, socket, head).catch((error: unknown) => { app.log.error(error); socket.destroy(); });
  };
  http.on("upgrade", upgrade);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    http.off("upgrade", upgrade);
    stopListening();
    stopCaptions?.();
    for (const watch of watches.values()) clearInterval(watch.timer);
    watches.clear();
    for (const websocket of sockets) websocket.close(closeCodes.goingAway, "The server is going away.");
    // A client that does not answer the closing handshake within a second is cut off, so that stopping does not wait for it.
    const until = Date.now() + 1000;
    while (sockets.size && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    for (const websocket of sockets) websocket.terminate();
  }
  // Sessions end before the HTTP server closes, which waits for every connection.
  app.addHook("preClose", close);
  /** Sends an ephemeral live message (such as a reaction) to every open session of this call on this process. */
  function broadcast(workspace: string, call: string, message: CallLiveMessage) {
    const watch = watches.get(keyOf(workspace, call));
    if (!watch) return;
    const encoded = new Map<number, string>();
    for (const session of watch.sessions.values()) {
      if (!session.websocket.open) continue;
      const version = versionOf(session.websocket);
      let text = encoded.get(version);
      if (!text) {
        text = JSON.stringify({ version, event: "live", callId: session.call, messages: [message] } satisfies SignalingLive);
        encoded.set(version, text);
      }
      session.websocket.send(text);
    }
  }

  return {
    /** How many sessions this process holds, for the module's status. */
    sessions: () => [...watches.values()].reduce((sum, watch) => sum + watch.sessions.size, 0),
    broadcast,
    close,
  };
}
