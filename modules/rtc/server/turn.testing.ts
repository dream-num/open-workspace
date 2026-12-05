import { createHmac } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { decodeStun, encodeStun, encodeXorAddress, stunAttributes as ATTRIBUTE, stunIntegrityHolds, stunKey, stunTypes as TYPE } from "./probe.ts";

/*
 * A stand-in TURN server for tests (R4; RAT-16): as much of RFC 8489 and RFC 8656 as a device's first steps need,
 * over UDP and over TCP, checking credentials by the REST scheme coturn's `use-auth-secret` uses. It relays nothing.
 * It answers Binding requests, challenges an Allocate without credentials, accepts one whose username has not
 * expired and whose MESSAGE-INTEGRITY was made with the shared secret, and lets an allocation go on Refresh.
 */

export interface TurnStandInOptions {
  secret: string;
  realm?: string;
  /** Bind address (default 127.0.0.1). */
  host?: string;
  /** Listen on UDP; false is a network that lets no UDP through to it. */
  udp?: boolean;
  /** Listen on TCP. */
  tcp?: boolean;
  /** Optional TLS key and certificate to also listen for `turns:` allocations over TLS. */
  tls?: { key: string | Buffer; cert: string | Buffer };
  /** Give relays to anyone, as a TURN server without authentication does. */
  open?: boolean;
  now?: () => number;
}

export async function turnStandIn(options: TurnStandInOptions) {
  const realm = options.realm ?? "turn.test", now = options.now ?? Date.now, host = options.host ?? "127.0.0.1";
  const nonce = Buffer.from("stand-in-nonce-1");
  const allocations: string[] = [], released: string[] = [], refused: string[] = [];
  const error = (type: number, transaction: Buffer, code: number, reason: string, more: [number, Buffer][] = []) =>
    encodeStun(type, transaction, [[ATTRIBUTE.errorCode, Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(reason)])], ...more]);

  function answer(raw: Buffer, from: { address: string; port: number }): Buffer | undefined {
    const message = decodeStun(raw);
    if (!message) return undefined;
    const { type, transaction, attributes } = message;
    if (type === TYPE.binding) return encodeStun(TYPE.bindingOk, transaction, [[ATTRIBUTE.mapped, encodeXorAddress(from.address.replace(/^::ffff:/, ""), from.port)]]);
    if (type !== TYPE.allocate && type !== TYPE.refresh) return undefined;
    const errorType = type | 0x0110;
    if (type === TYPE.allocate && options.open) return encodeStun(TYPE.allocateOk, transaction, [[ATTRIBUTE.relayed, encodeXorAddress("127.0.0.1", 49152)]]);
    const username = attributes.get(ATTRIBUTE.username)?.toString("utf8");
    if (!username) return error(errorType, transaction, 401, "Unauthorized", [[ATTRIBUTE.realm, Buffer.from(realm)], [ATTRIBUTE.nonce, nonce]]);
    const expires = Number(username.split(":")[0]);
    const password = createHmac("sha1", options.secret).update(username).digest("base64");
    if (!(expires > now() / 1000) || !stunIntegrityHolds(raw, stunKey(username, realm, password)) || !attributes.get(ATTRIBUTE.nonce)?.equals(nonce)) {
      refused.push(username);
      return error(errorType, transaction, 401, "Unauthorized", [[ATTRIBUTE.realm, Buffer.from(realm)], [ATTRIBUTE.nonce, nonce]]);
    }
    if (type === TYPE.refresh) { released.push(username); return encodeStun(0x0104, transaction, [[ATTRIBUTE.lifetime, Buffer.alloc(4)]]); }
    allocations.push(username);
    const lifetime = Buffer.alloc(4);
    lifetime.writeUInt32BE(600);
    return encodeStun(TYPE.allocateOk, transaction, [[ATTRIBUTE.relayed, encodeXorAddress("127.0.0.1", 49152)], [ATTRIBUTE.lifetime, lifetime]]);
  }

  const closers: (() => Promise<void>)[] = [];
  let udpPort = 0, tcpPort = 0, tlsPort = 0;
  const handleStream = (socket: Socket, sockets: Set<Socket>) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 20 && buffered.length >= 20 + buffered.readUInt16BE(2)) {
        const size = 20 + buffered.readUInt16BE(2);
        const reply = answer(buffered.subarray(0, size), { address: socket.remoteAddress ?? "127.0.0.1", port: socket.remotePort ?? 0 });
        buffered = buffered.subarray(size);
        if (reply) socket.write(reply);
      }
    });
  };
  if (options.udp !== false) {
    const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
    socket.on("message", (raw, from) => { const reply = answer(raw, from); if (reply) socket.send(reply, from.port, from.address); });
    await new Promise<void>((resolve) => socket.bind(0, host, resolve));
    udpPort = socket.address().port;
    closers.push(() => new Promise((resolve) => socket.close(() => resolve())));
  }
  if (options.tcp !== false) {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => handleStream(socket, sockets));
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    tcpPort = (server.address() as AddressInfo).port;
    closers.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  }
  if (options.tls) {
    const sockets = new Set<Socket>();
    const server = createTlsServer({ key: options.tls.key, cert: options.tls.cert }, (socket) => handleStream(socket, sockets));
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    tlsPort = (server.address() as AddressInfo).port;
    closers.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  }
  return {
    udpPort, tcpPort, tlsPort, realm,
    /** The usernames that were given a relay, that gave it back, and that were refused. */
    allocations, released, refused,
    close: async () => { await Promise.all(closers.map((close) => close())); },
  };
}
export type TurnStandIn = Awaited<ReturnType<typeof turnStandIn>>;
