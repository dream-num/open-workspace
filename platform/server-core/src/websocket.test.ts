import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { acceptWebSocket, closeCodes, type WebSocketConnection } from "./websocket.ts";

/* The server's side of a WebSocket (websocket.ts), against Node's own client and against frames written by hand. */

async function serve(context: TestContext, options: Parameters<typeof acceptWebSocket>[3] = {}) {
  const accepted: WebSocketConnection[] = [];
  const all: WebSocketConnection[] = [];
  const server: Server = createServer();
  server.on("upgrade", (request, socket, head) => {
    const websocket = acceptWebSocket(request, socket, head, options);
    if (websocket) { accepted.push(websocket); all.push(websocket); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { for (const websocket of all) websocket.terminate(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  const next = async () => {
    while (!accepted.length) await new Promise((resolve) => setTimeout(resolve, 5));
    return accepted.shift()!;
  };
  return { url: `ws://127.0.0.1:${port}/live`, port, next };
}

const opened = (client: WebSocket) => new Promise<void>((resolve, reject) => { client.onopen = () => resolve(); client.onerror = () => reject(new Error("The connection failed.")); });
const message = (client: WebSocket) => new Promise<string>((resolve) => { client.onmessage = (event) => resolve(String(event.data)); });
const closed = (client: WebSocket) => new Promise<{ code: number; reason: string }>((resolve) => { client.onclose = (event) => resolve({ code: event.code, reason: event.reason }); });

test("text messages go both ways, with the subprotocol both sides speak", async (context) => {
  const { url, next } = await serve(context, { protocols: ["chat.v2", "chat.v1"] });
  const client = new WebSocket(url, ["chat.v1"]);
  await opened(client);
  const server = await next();
  assert.equal(server.protocol, "chat.v1");
  assert.equal(client.protocol, "chat.v1");
  const heard = new Promise<string>((resolve) => server.once("message", resolve));
  // Long enough to need the 16-bit length, and not only ASCII.
  const long = `${"x".repeat(300)} é中`;
  client.send(long);
  assert.equal(await heard, long);
  const answer = message(client);
  const broadcast = {};
  server.send("été", broadcast);
  assert.equal(await answer, "été");
  const repeated = message(client);
  server.send("été", broadcast);
  assert.equal(await repeated, "été");
  const changed = message(client);
  server.send("different", broadcast);
  assert.equal(await changed, "different");
  const big = "y".repeat(70_000);
  const bigAnswer = message(client);
  server.send(big);
  assert.equal(await bigAnswer, big);
});

test("the closing handshake ends the connection on both sides, with its code", async (context) => {
  const { url, next } = await serve(context);
  const client = new WebSocket(url);
  await opened(client);
  const server = await next();
  const ended = new Promise<[number, string]>((resolve) => server.once("close", (code, reason) => resolve([code, reason])));
  const gone = closed(client);
  server.close(closeCodes.tryAgainLater, "Later, please.");
  assert.deepEqual(await gone, { code: closeCodes.tryAgainLater, reason: "Later, please." });
  assert.equal((await ended)[0], closeCodes.tryAgainLater);
  assert.equal(server.send("too late"), false);

  // Closed by the client, the server is told the client's code.
  const second = new WebSocket(url);
  await opened(second);
  const other = await next();
  const told = new Promise<[number, string]>((resolve) => other.once("close", (code, reason) => resolve([code, reason])));
  second.close(4000, "Bye");
  assert.deepEqual(await told, [4000, "Bye"]);
});

test("a ping is answered with a pong", async (context) => {
  const { url, next } = await serve(context);
  const client = new WebSocket(url);
  await opened(client);
  const server = await next();
  const pong = new Promise<void>((resolve) => server.once("pong", resolve));
  server.ping();
  await pong;
});

test("a long close reason is cut between characters", async (context) => {
  const { url, next } = await serve(context);
  const client = new WebSocket(url);
  await opened(client);
  const server = await next();
  const gone = closed(client);
  server.close(closeCodes.normal, "é".repeat(100));
  const { reason } = await gone;
  assert.equal(reason, "é".repeat(61));
});

/** A connection that writes frames by hand, to send what a well-behaved client never would. */
async function raw(port: number, path = "/live", headers: Record<string, string> = {}) {
  const socket: Socket = connect(port, "127.0.0.1");
  await new Promise((resolve) => socket.once("connect", resolve));
  const all = { Host: `127.0.0.1:${port}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...headers };
  socket.write(`GET ${path} HTTP/1.1\r\n${Object.entries(all).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`);
  let received = Buffer.alloc(0);
  socket.on("data", (chunk) => { received = Buffer.concat([received, chunk]); });
  const ended = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  return {
    socket,
    /** Everything the server sent, once it ended the connection. */
    async all() { await ended; return received; },
    frame(opcode: number, payload: Buffer, { fin = true, masked = true } = {}) {
      const mask = Buffer.from([1, 2, 3, 4]);
      const head = Buffer.from([(fin ? 0x80 : 0) | opcode, (masked ? 0x80 : 0) | payload.length]);
      const body = Buffer.from(payload);
      if (masked) for (let index = 0; index < body.length; index++) body[index] ^= mask[index & 3];
      socket.write(Buffer.concat(masked ? [head, mask, body] : [head, body]));
    },
  };
}

/** The close code in the last frame the server sent. */
function closeCodeOf(received: Buffer) {
  const at = received.indexOf("\r\n\r\n") + 4;
  let offset = at;
  let code = -1;
  while (offset + 2 <= received.length) {
    const opcode = received[offset] & 0x0f;
    const length = received[offset + 1] & 0x7f;
    if (opcode === 0x8) code = received.readUInt16BE(offset + 2);
    offset += 2 + length;
  }
  return code;
}

test("what breaks the protocol is refused with the code that says why", async (context) => {
  const { port, next } = await serve(context, { maxMessageBytes: 32 });
  const cases: [string, (connection: Awaited<ReturnType<typeof raw>>) => void, number][] = [
    ["an unmasked frame", (connection) => connection.frame(0x1, Buffer.from("hi"), { masked: false }), closeCodes.protocolError],
    ["a binary message", (connection) => connection.frame(0x2, Buffer.from([1, 2, 3])), closeCodes.unsupportedData],
    ["a message past the limit", (connection) => connection.frame(0x1, Buffer.alloc(40, 0x61)), closeCodes.tooBig],
    ["text that is not UTF-8", (connection) => connection.frame(0x1, Buffer.from([0xc3, 0x28])), closeCodes.invalidData],
    ["a continuation with nothing to continue", (connection) => connection.frame(0x0, Buffer.from("x")), closeCodes.protocolError],
  ];
  for (const [name, send, code] of cases) {
    const connection = await raw(port);
    await next();
    send(connection);
    assert.equal(closeCodeOf(await connection.all()), code, name);
  }
});

test("a message sent in several frames arrives whole", async (context) => {
  const { port, next } = await serve(context);
  const connection = await raw(port);
  const server = await next();
  const heard = new Promise<string>((resolve) => server.once("message", resolve));
  connection.frame(0x1, Buffer.from("Hello, "), { fin: false });
  // A ping may come between the parts of a message.
  connection.frame(0x9, Buffer.from("p"));
  connection.frame(0x0, Buffer.from("world"));
  assert.equal(await heard, "Hello, world");
  connection.socket.destroy();
});

test("an endpoint that asks for binary receives whole messages beside text", { timeout: 5_000 }, async (context) => {
  const { url, port, next } = await serve(context, { binary: true, maxMessageBytes: 8 });
  const client = new WebSocket(url);
  await opened(client);
  const server = await next();
  const heard: (Buffer | string)[] = [];
  server.on("binary", (data) => heard.push(data));
  const receivedText = new Promise<void>((resolve) => server.once("message", (text) => { heard.push(text); resolve(); }));
  client.send(new Uint8Array([1, 2, 3, 254]));
  client.send("stop");
  await receivedText;
  assert.deepEqual(heard, [Buffer.from([1, 2, 3, 254]), "stop"]);
  client.close();
  // In several frames, and too long: the limit holds for binary messages as for text.
  const connection = await raw(port);
  const second = await next();
  const whole = new Promise<Buffer>((resolve) => second.once("binary", resolve));
  connection.frame(0x2, Buffer.from([9, 8]), { fin: false });
  connection.frame(0x0, Buffer.from([7]));
  assert.deepEqual(await whole, Buffer.from([9, 8, 7]));
  connection.frame(0x2, Buffer.alloc(5), { fin: false });
  connection.frame(0x0, Buffer.alloc(4));
  assert.equal(closeCodeOf(await connection.all()), closeCodes.tooBig);
  connection.socket.destroy();
});

test("a request that is not a WebSocket handshake this side speaks is answered and ended", async (context) => {
  const { port } = await serve(context);
  const old = await raw(port, "/live", { "Sec-WebSocket-Version": "8" });
  const answer = (await old.all()).toString();
  assert.match(answer, /^HTTP\/1\.1 426 /);
  assert.match(answer, /Sec-WebSocket-Version: 13/);
  const keyless = await raw(port, "/live", { "Sec-WebSocket-Key": "short" });
  assert.match((await keyless.all()).toString(), /^HTTP\/1\.1 400 /);
});
