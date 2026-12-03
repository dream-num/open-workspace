import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import type { OpenOutsideSocket } from "@open-workspace/server-core/kept-connections";
import { acceptWebSocket, type WebSocketConnection } from "@open-workspace/server-core/websocket";
import { sealDelivery, type DeliveryScope } from "./receive.ts";

/*
 * Test data and a stand-in for Discord's Gateway. Its frames are those of docs.discord.com's "Gateway" and "Gateway
 * Events" pages: Hello (op 10), Identify (op 2), Heartbeat (op 1) and its acknowledgement (op 11), Resume (op 6),
 * Invalid Session (op 9), Reconnect (op 7), and dispatches (op 0) with their sequence numbers, which a resumed session
 * replays from the number it names.
 */

export const applicationId = "1300000000000000001";
export const botUserId = "1300000000000000002";
export const speakerId = "1300000000000000003";
export const guildId = "1300000000000000004";
export const channelId = "1300000000000000005";
export const dmChannelId = "1300000000000000006";
export const botToken = "test-discord-bot-token";
export const otherGuildId = "1300000000000000007";
export const testCredentials = { applicationId, botToken, guildIds: guildId };
export const now = 1_800_000_000_000;

export interface MessageFixture {
  id: string;
  channel?: string;
  /** Absent for a direct message. */
  guild?: string | null;
  author?: { id: string; username?: string; global_name?: string | null; bot?: boolean };
  content?: string;
  mentions?: { id: string; username: string; global_name?: string | null }[];
  type?: number;
}

/** A MESSAGE_CREATE dispatch's `d`: a mention of the bot in a server's channel unless told otherwise. */
export function messageCreate(message: MessageFixture) {
  const guild = message.guild === undefined ? guildId : message.guild;
  return {
    id: message.id, channel_id: message.channel ?? channelId, ...(guild === null ? {} : { guild_id: guild }),
    author: message.author ?? { id: speakerId, username: "ada", global_name: "Ada" },
    content: message.content ?? `<@${botUserId}> summarize the plan`,
    mentions: message.mentions ?? (guild === null ? [] : [{ id: botUserId, username: "workspace", global_name: null }]),
    mention_everyone: false, type: message.type ?? 0, timestamp: new Date(now).toISOString(), edited_timestamp: null, tts: false, attachments: [], embeds: [],
  };
}

export const frame = (d: object, s = 7, t = "MESSAGE_CREATE") => JSON.stringify({ op: 0, s, t, d });
/** A message as the connection hands it on, sealed with the test credentials at `at`. */
export const sealed = (message: MessageFixture, at = now, s = 7, scope: DeliveryScope = "inside"): PlatformDelivery =>
  sealDelivery(frame(messageCreate(message), s), testCredentials, at, scope);

/** The Gateway's own addresses, which the stand-in answers in place of Discord. */
export const gatewayUrl = "wss://gateway.discord.gg";
export const resumeUrl = "wss://gateway-us-east1-b.discord.gg";

interface StandInSession { id: string; seq: number; events: { s: number; t: string; d: object }[]; connection?: WebSocketConnection }

/**
 * A Gateway for one bot: it identifies the bot by its token, keeps each session's dispatches, sends them to the
 * session's connection, and replays those after a resume's sequence number. A dispatch made while no connection holds
 * the session waits for the next resume, as Discord's do.
 */
export async function gatewayStandIn(options: { token?: string; application?: string; heartbeatMs?: number } = {}) {
  const token = options.token ?? botToken, application = options.application ?? applicationId;
  const sessions = new Map<string, StandInSession>();
  const connections = new Set<WebSocketConnection>();
  const counts = { identified: 0, resumed: 0, invalid: 0, heartbeats: 0, opened: 0 };
  const identifiedIntents: number[] = [];
  /** The close codes clients closed with, in order. A client's 1000 or 1001 ends its session, as Discord's does. */
  const closes: number[] = [];
  let acknowledge = true;
  let latest: StandInSession | undefined;
  const server: Server = createServer((_request, response) => { response.statusCode = 404; response.end(); });
  server.on("upgrade", (request, socket, head) => {
    const connection = acceptWebSocket(request, socket, head);
    if (!connection) return;
    counts.opened++;
    connections.add(connection);
    let session: StandInSession | undefined;
    const send = (payload: object) => connection.send(JSON.stringify(payload));
    connection.on("close", (code) => {
      connections.delete(connection);
      closes.push(code);
      if (session?.connection === connection) session.connection = undefined;
      if (session && (code === 1000 || code === 1001)) sessions.delete(session.id);
    });
    connection.on("message", (text) => {
      const { op, d } = JSON.parse(text) as { op: number; d: Record<string, unknown> | number | null };
      if (op === 1) {
        counts.heartbeats++;
        if (acknowledge) send({ op: 11, d: null, s: null, t: null });
      } else if (op === 2) {
        const identify = d as { token?: string; intents?: number };
        if (typeof identify.intents === "number") identifiedIntents.push(identify.intents);
        if (identify.token !== token) return connection.close(4004, "Authentication failed.");
        counts.identified++;
        session = { id: "session-" + (sessions.size + 1), seq: 0, events: [], connection };
        sessions.set(session.id, session);
        latest = session;
        emit(session, "READY", { v: 10, user: { id: botUserId, username: "workspace", bot: true }, guilds: [], session_id: session.id, resume_gateway_url: resumeUrl,
          application: { id: application, flags: 0 }, intents: identify.intents });
      } else if (op === 6) {
        const resume = d as { token?: string; session_id?: string; seq?: number | null };
        const found = resume.token === token ? sessions.get(String(resume.session_id)) : undefined;
        if (!found) {
          counts.invalid++;
          return send({ op: 9, d: false, s: null, t: null });
        }
        counts.resumed++;
        found.connection?.close(4000, "Resumed elsewhere.");
        session = found;
        found.connection = connection;
        for (const event of found.events) if (event.s > (resume.seq ?? 0)) send({ op: 0, ...event });
        emit(found, "RESUMED", {});
      }
    });
    send({ op: 10, d: { heartbeat_interval: options.heartbeatMs ?? 1_000 }, s: null, t: null });
  });
  function emit(session: StandInSession, t: string, d: object) {
    const event = { s: ++session.seq, t, d };
    session.events.push(event);
    session.connection?.send(JSON.stringify({ op: 0, ...event }));
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const opened: string[] = [];
  /** Node's WebSocket, sent to the stand-in in place of Discord's hosts: the address the connector chose is kept in `opened`. */
  const socket: OpenOutsideSocket = (url, on) => {
    opened.push(url);
    const address = new URL(url);
    if (!["gateway.discord.gg", new URL(resumeUrl).hostname].includes(address.hostname)) throw new Error("Not one of Discord's Gateway hosts: " + url);
    const client = new WebSocket(local + address.pathname + address.search);
    let closed = false;
    const end = (code: number, reason: string) => { if (!closed) { closed = true; on.close(code, reason); } };
    client.addEventListener("open", () => on.open());
    client.addEventListener("message", (event) => { if (typeof event.data === "string") on.message(event.data); });
    client.addEventListener("close", (event) => end(event.code || 1006, event.reason));
    client.addEventListener("error", () => end(1006, ""));
    return { send: (text) => { if (client.readyState === WebSocket.OPEN) client.send(text); }, close: (code, reason) => client.close(code, reason) };
  };
  return {
    socket, opened, counts, closes, identifiedIntents,
    event(type: string, data: object) {
      if (!latest) throw new Error("No session was identified yet.");
      emit(latest, type, data);
    },
    /** Dispatches a message to the latest session, at once if a connection holds it, or at its next resume. */
    message(message: MessageFixture) {
      if (!latest) throw new Error("No session was identified yet.");
      emit(latest, "MESSAGE_CREATE", messageCreate(message));
    },
    /** A dispatch the connector does not hand on, which still moves the sequence. */
    other() { if (latest) emit(latest, "TYPING_START", { channel_id: channelId, user_id: speakerId }); },
    /** Asks the client to reconnect and resume (op 7). */
    reconnect() { for (const connection of connections) connection.send(JSON.stringify({ op: 7, d: null, s: null, t: null })); },
    /** Cuts every connection without a closing handshake, as a network that fails does. */
    drop() { for (const connection of connections) connection.terminate(); },
    /** Stops acknowledging heartbeats, so that the client finds the connection a zombie. */
    silence(on = true) { acknowledge = !on; },
    connected: () => [...sessions.values()].filter((session) => session.connection).length,
    session: () => latest?.id,
    async close() {
      for (const connection of connections) connection.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
