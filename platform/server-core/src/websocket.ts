import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

/*
 * The server's side of a WebSocket (RFC 6455), on a connection the HTTP server hands over with its `upgrade` event:
 * text messages, pings, and the closing handshake. No extension is agreed on, binary messages are refused unless the
 * endpoint asks for them (voice input's audio), and a message has a size limit. It is the workspace's own because the platform has no WebSocket server among its
 * dependencies (the Univer SDK brings one for collaboration alone), and what a channel of short JSON messages needs
 * is this much.
 */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** How long the closing handshake may take before the connection is cut. */
const CLOSING_MS = 5_000;
const TEXT = 0x1, BINARY = 0x2, CONTINUATION = 0x0, CLOSE = 0x8, PING = 0x9, PONG = 0xa;

/** The close codes this side sends (RFC 6455, section 7.4.1). */
export const closeCodes = {
  normal: 1000, goingAway: 1001, protocolError: 1002, unsupportedData: 1003, invalidData: 1007, policy: 1008, tooBig: 1009, internal: 1011, tryAgainLater: 1013,
} as const;

export interface WebSocketOptions {
  /** The subprotocols this side speaks, in its order of preference. One the client offers is chosen. */
  protocols?: readonly string[];
  /** The largest message a client may send, in bytes. */
  maxMessageBytes?: number;
  /** Accepts binary messages, each as a `binary` event. Without it one ends the connection: the channel speaks text. */
  binary?: boolean;
}

/**
 * One accepted connection. `message` carries each text message, `binary` each binary one where the endpoint accepts
 * them; `close` comes once, with the code and the reason.
 */
export class WebSocketConnection extends EventEmitter<{ message: [text: string]; binary: [data: Buffer]; pong: []; close: [code: number, reason: string] }> {
  /** The subprotocol agreed on, or "" when none was. */
  readonly protocol: string;
  #socket: Duplex;
  #state: "open" | "closing" | "closed" = "open";
  #timer: NodeJS.Timeout | undefined;
  #received: { code: number; reason: string } | undefined;

  constructor(socket: Duplex, protocol: string) {
    super();
    this.#socket = socket;
    this.protocol = protocol;
  }

  /** Whether messages can still be sent. */
  get open() { return this.#state === "open"; }
  /** Bytes written and not sent yet: what a reader that does not keep up lets pile up. */
  get buffered() { return this.#socket.writableLength; }

  /** Keep the original frames separate while allowing a single vectored write. */
  batch(write: () => void) {
    this.#socket.cork();
    try { write(); }
    finally { this.#socket.uncork(); }
  }

  writable(timeout: number): Promise<void> | undefined {
    const socket = this.#socket;
    if (!socket.writableNeedDrain) return;
    return new Promise<void>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        socket.off("drain", ready);
        socket.off("close", stopped);
      };
      const ready = () => { clear(); resolve(); };
      const stopped = () => { clear(); reject(new Error("The socket did not drain.")); };
      const timer = setTimeout(stopped, timeout);
      timer.unref();
      socket.once("drain", ready);
      socket.once("close", stopped);
    });
  }

  /** Sends a text message; false once the connection is closing. */
  send(text: string, broadcast?: object) {
    if (this.#state !== "open" || !this.#socket.writable) return false;
    // Server frames are unmasked and identical across sockets. A live delivery
    // owns its key, so its bytes can be collected as soon as its queues drain.
    let cached = broadcast && broadcasts.get(broadcast);
    if (!cached || cached.text !== text) {
      cached = { text, bytes: frame(TEXT, Buffer.from(text, "utf8")) };
      if (broadcast) broadcasts.set(broadcast, cached);
    }
    this.#socket.write(cached.bytes);
    return true;
  }

  ping() {
    if (this.#state === "open") this.#socket.write(frame(PING, Buffer.alloc(0)));
  }

  /** Starts the closing handshake; the connection ends when the client answers, or after a few seconds. */
  close(code: number = closeCodes.normal, reason = "") {
    if (this.#state !== "open") return;
    this.#state = "closing";
    const text = Buffer.from(reason, "utf8");
    // A reason gets the 123 bytes a control frame leaves for it, cut between characters.
    let length = Math.min(text.length, 123);
    while (length > 0 && length < text.length && (text[length] & 0xc0) === 0x80) length--;
    const payload = Buffer.alloc(2 + length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2, 0, length);
    this.#socket.write(frame(CLOSE, payload));
    this.#cutLater();
  }

  /** A client that does not finish the closing handshake is cut off. */
  #cutLater() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.terminate(), CLOSING_MS);
    this.#timer.unref();
  }

  /** Ends the connection at once, without the closing handshake. */
  terminate() {
    this.#socket.destroy();
  }

  /** What the reading side does: messages, pings, and the client's closing. Called by `acceptWebSocket` only. */
  received(opcode: number, payload: Buffer) {
    if (opcode === PING) {
      if (this.#state === "open") this.#socket.write(frame(PONG, payload));
    } else if (opcode === PONG) {
      this.emit("pong");
    } else if (opcode === CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.#received = { code, reason: payload.length > 2 ? payload.subarray(2).toString("utf8") : "" };
      // The client began it: answer with its code, or say that the code is not one a client may send, then end the
      // connection, as the server ends it first.
      if (this.#state === "open") {
        const answer = Buffer.alloc(code === 1005 ? 0 : 2);
        if (answer.length) answer.writeUInt16BE(sendable(code) ? code : closeCodes.protocolError, 0);
        this.#socket.write(frame(CLOSE, answer));
      }
      this.#state = "closing";
      this.#socket.end();
      this.#cutLater();
    } else if (this.#state === "open") {
      if (opcode === BINARY) this.emit("binary", payload);
      else this.emit("message", payload.toString("utf8"));
    }
  }

  /** Refuses what breaks the protocol: says why, and ends the connection. */
  fail(code: number, reason: string) {
    this.close(code, reason);
    this.#socket.end();
  }

  /** The connection ended, one way or another. */
  ended() {
    if (this.#state === "closed") return;
    this.#state = "closed";
    clearTimeout(this.#timer);
    this.emit("close", this.#received?.code ?? 1006, this.#received?.reason ?? "");
  }
}

const broadcasts = new WeakMap<object, { text: string; bytes: Buffer }>();

/** The codes an endpoint may put in a close frame (RFC 6455, section 7.4). */
const sendable = (code: number) => (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);

/** A frame as the server sends it: whole, and not masked. */
function frame(opcode: number, payload: Buffer) {
  const length = payload.length;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65_536) { head[1] = 126; head.writeUInt16BE(length, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(length), 2); }
  return Buffer.concat([head, payload]);
}

const strict = new TextDecoder("utf-8", { fatal: true });
const isWhole = (bytes: Uint8Array) => { try { strict.decode(bytes); return true; } catch { return false; } };

/** Answers a handshake that cannot be accepted, and ends the connection. */
function refuse(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}) {
  const body = Buffer.from(text, "utf8");
  const lines = Object.entries({ Connection: "close", "Content-Type": "text/plain; charset=utf-8", "Content-Length": String(body.length), ...headers }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines}\r\n`), body]));
  return undefined;
}

/**
 * Accepts a WebSocket on a connection the HTTP server's `upgrade` event handed over, with the bytes that came after
 * its head. Answers `undefined` when the request was not a WebSocket handshake this side accepts, having said why
 * and ended the connection.
 */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer, options: WebSocketOptions = {}): WebSocketConnection | undefined {
  const maxMessage = options.maxMessageBytes ?? 64 * 1024;
  if (request.method !== "GET") return refuse(socket, 405, "A WebSocket is opened with GET.", { Allow: "GET" });
  const key = request.headers["sec-websocket-key"];
  const connection = String(request.headers.connection ?? "").toLowerCase().split(",").map((part) => part.trim());
  if (String(request.headers.upgrade ?? "").toLowerCase() !== "websocket" || !connection.includes("upgrade") || typeof key !== "string" || Buffer.from(key, "base64").length !== 16) {
    return refuse(socket, 400, "This address speaks WebSocket only.");
  }
  if (request.headers["sec-websocket-version"] !== "13") return refuse(socket, 426, "This server speaks WebSocket version 13.", { "Sec-WebSocket-Version": "13" });
  const offered = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const protocol = options.protocols?.find((entry) => offered.includes(entry)) ?? "";

  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ""}\r\n`);
  // Messages are small and go at once; a quiet connection is the pings' business, not a timeout's.
  const tcp = socket as Partial<Socket>;
  tcp.setNoDelay?.(true);
  tcp.setTimeout?.(0);
  const websocket = new WebSocketConnection(socket, protocol);

  let pending: Buffer = Buffer.alloc(0);
  // The parts of a message that came in several frames, and their length so far.
  let parts: Buffer[] | undefined;
  let partsLength = 0;
  let partsBinary = false;
  let failed = false;
  const fail = (code: number, reason: string) => { failed = true; websocket.fail(code, reason); };

  function read(chunk: Buffer) {
    if (failed) return;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 2 && !failed) {
      const fin = (pending[0] & 0x80) !== 0;
      const opcode = pending[0] & 0x0f;
      if (pending[0] & 0x70) return fail(closeCodes.protocolError, "No extension was agreed on.");
      if (!(pending[1] & 0x80)) return fail(closeCodes.protocolError, "A client masks every frame it sends.");
      let length = pending[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        const high = pending.readUInt32BE(2);
        // Anything this long is past every limit; the exact number is not needed to say so.
        length = high ? Number.MAX_SAFE_INTEGER : pending.readUInt32BE(6);
        at = 10;
      }
      const control = opcode >= 0x8;
      if (control && (!fin || length > 125)) return fail(closeCodes.protocolError, "A control frame is whole and short.");
      if (!control && partsLength + length > maxMessage) return fail(closeCodes.tooBig, `A message holds at most ${maxMessage} bytes.`);
      if (pending.length < at + 4 + length) return;
      const mask = pending.subarray(at, at + 4);
      const payload = Buffer.from(pending.subarray(at + 4, at + 4 + length));
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      pending = pending.subarray(at + 4 + length);

      if (opcode === BINARY && !options.binary) return fail(closeCodes.unsupportedData, "This channel speaks text.");
      if (opcode === TEXT || opcode === BINARY || opcode === CONTINUATION) {
        if (opcode !== CONTINUATION && parts) return fail(closeCodes.protocolError, "A message began before the last one ended.");
        if (opcode === CONTINUATION && !parts) return fail(closeCodes.protocolError, "A continuation came without a message to continue.");
        if (opcode !== CONTINUATION) partsBinary = opcode === BINARY;
        parts = [...parts ?? [], payload];
        partsLength += length;
        if (!fin) continue;
        const message = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        parts = undefined;
        partsLength = 0;
        if (partsBinary) { websocket.received(BINARY, message); continue; }
        if (!isWhole(message)) return fail(closeCodes.invalidData, "A text message is UTF-8.");
        websocket.received(TEXT, message);
      } else if (opcode === CLOSE || opcode === PING || opcode === PONG) {
        if (opcode === CLOSE && (length === 1 || (length > 2 && !isWhole(payload.subarray(2))))) return fail(closeCodes.protocolError, "A close frame holds a code and a reason in UTF-8.");
        websocket.received(opcode, payload);
      } else {
        return fail(closeCodes.protocolError, `There is no frame of kind ${opcode}.`);
      }
    }
  }

  socket.on("data", read);
  socket.on("error", () => socket.destroy());
  socket.on("end", () => socket.end());
  socket.on("close", () => websocket.ended());
  // What came with the handshake is read once whoever accepted the connection has had a chance to listen.
  if (head.length) queueMicrotask(() => read(head));
  return websocket;
}
