import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/*
 * The server's side of a WebSocket (RFC 6455), for the one stream a session has: binary messages are audio frames,
 * text messages control. It is the service's own because the service depends on the workspace's contracts alone, and
 * the workspace's own WebSocket server lives in a package that runs modules. No extension is agreed on, a message
 * has a size limit, and a client's frames are masked or the connection ends.
 */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TEXT = 0x1, BINARY = 0x2, CONTINUATION = 0x0, CLOSE = 0x8, PING = 0x9, PONG = 0xa;
export const closeCodes = { normal: 1000, goingAway: 1001, protocolError: 1002, policy: 1008, tooBig: 1009, internal: 1011 } as const;

export interface StreamSocket {
  readonly open: boolean;
  /** Bytes written and not sent yet: what a reader that does not keep up lets pile up. */
  readonly buffered: number;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  /** Says why, and ends the connection. */
  close(code?: number, reason?: string): void;
}
export interface StreamHandlers { text(text: string): void; binary(bytes: Buffer): void; closed(): void }

function frame(opcode: number, payload: Uint8Array) {
  const length = payload.byteLength;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65_536) { head[1] = 126; head.writeUInt16BE(length, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(length), 2); }
  return Buffer.concat([head, payload]);
}

/** Whether a request asks for a WebSocket this side speaks. */
export function isWebSocketRequest(request: IncomingMessage) {
  const key = request.headers["sec-websocket-key"];
  const connection = String(request.headers.connection ?? "").toLowerCase().split(",").map((part) => part.trim());
  return request.method === "GET" && String(request.headers.upgrade ?? "").toLowerCase() === "websocket" && connection.includes("upgrade")
    && typeof key === "string" && Buffer.from(key, "base64").length === 16 && request.headers["sec-websocket-version"] === "13";
}

/** Answers a handshake the caller already found acceptable, and reads the connection from then on. */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer, maxMessageBytes: number, handlers: (socket: StreamSocket) => StreamHandlers): StreamSocket {
  const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  (socket as { setNoDelay?(on: boolean): void }).setNoDelay?.(true);
  (socket as { setTimeout?(ms: number): void }).setTimeout?.(0);

  let open = true, ended = false;
  const connection: StreamSocket = {
    get open() { return open && socket.writable; },
    get buffered() { return socket.writableLength; },
    sendText(text) { if (connection.open) socket.write(frame(TEXT, Buffer.from(text, "utf8"))); },
    sendBinary(bytes) { if (connection.open) socket.write(frame(BINARY, bytes)); },
    close(code = closeCodes.normal, reason = "") {
      if (!open) return;
      open = false;
      const text = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.alloc(2 + text.length);
      payload.writeUInt16BE(code, 0);
      text.copy(payload, 2);
      if (socket.writable) socket.write(frame(CLOSE, payload));
      socket.end();
      // A peer that does not finish the closing is cut off.
      setTimeout(() => socket.destroy(), 2_000).unref();
    },
  };
  const handle = handlers(connection);
  const end = () => { if (ended) return; ended = true; open = false; handle.closed(); };

  let pending: Buffer = Buffer.alloc(0);
  let parts: Buffer[] | undefined, partsLength = 0, partsBinary = false;
  function read(chunk: Buffer) {
    if (!open) return;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 2 && open) {
      const fin = (pending[0] & 0x80) !== 0, opcode = pending[0] & 0x0f;
      if (pending[0] & 0x70) return connection.close(closeCodes.protocolError, "No extension was agreed on.");
      if (!(pending[1] & 0x80)) return connection.close(closeCodes.protocolError, "A client masks every frame it sends.");
      let length = pending[1] & 0x7f, offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        const long = pending.readBigUInt64BE(2);
        if (long > BigInt(maxMessageBytes)) return connection.close(closeCodes.tooBig, "The message is too large.");
        length = Number(long); offset = 10;
      }
      const control = opcode >= 0x8;
      if (control && (length > 125 || !fin)) return connection.close(closeCodes.protocolError, "A control frame is short and whole.");
      if (!control && partsLength + length > maxMessageBytes) return connection.close(closeCodes.tooBig, "The message is too large.");
      if (pending.length < offset + 4 + length) return;
      const mask = pending.subarray(offset, offset + 4);
      const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      pending = pending.subarray(offset + 4 + length);

      if (opcode === PING) { socket.write(frame(PONG, payload)); continue; }
      if (opcode === PONG) continue;
      if (opcode === CLOSE) return connection.close(closeCodes.normal);
      if (opcode === CONTINUATION ? !parts : opcode !== TEXT && opcode !== BINARY || parts !== undefined) return connection.close(closeCodes.protocolError, "The frames of a message are out of order.");
      if (opcode !== CONTINUATION) partsBinary = opcode === BINARY;
      if (!fin || parts) {
        (parts ??= []).push(payload);
        partsLength += payload.length;
        if (!fin) continue;
      }
      const message = parts ? Buffer.concat(parts, partsLength) : payload;
      parts = undefined; partsLength = 0;
      if (partsBinary) handle.binary(message);
      else handle.text(message.toString("utf8"));
    }
  }
  socket.on("data", read);
  // The HTTP server's connections stay half open: a peer that ended its side is gone, so this side ends too.
  socket.on("end", () => socket.destroy());
  socket.on("close", end);
  socket.on("error", () => socket.destroy());
  if (head.length) read(head);
  return connection;
}
