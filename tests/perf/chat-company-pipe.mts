// Windows OpenSSH can exhaust its descriptor table long before a company has
// connected. Carry each independent TCP connection on its own HTTP/2 stream
// through one SSH forward. Both ends are loopback-only test infrastructure.
import { once } from "node:events";
import { connect, createServer as createMultiplexer } from "node:http2";
import { connect as dial, createServer } from "node:net";
import type { ServerHttp2Session } from "node:http2";
import type { Duplex } from "node:stream";

function bridge(left: Duplex, right: Duplex) {
  left.on("error", () => right.destroy());
  right.on("error", () => left.destroy());
  left.on("close", () => right.destroy());
  right.on("close", () => left.destroy());
  left.pipe(right).pipe(left);
}

export async function receiveConnections(port: number) {
  const server = createMultiplexer({ settings: { maxConcurrentStreams: 16384 }, maxSessionMemory: 512 });
  const sessions = new Set<ServerHttp2Session>();
  server.on("session", session => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", stream => {
    stream.respond({ ":status": 200 });
    bridge(stream, dial(port, "127.0.0.1"));
  });
  server.listen(port + 3, "127.0.0.1");
  await once(server, "listening");
  return () => {
    server.close();
    for (const session of sessions) session.destroy();
  };
}

export async function forwardConnections(port: number, listener: number) {
  const session = connect(`http://127.0.0.1:${port + 3}`, { maxSessionMemory: 512 });
  await once(session, "remoteSettings");
  const server = createServer(socket => {
    if (session.closed || session.destroyed) {
      socket.destroy();
      return;
    }
    bridge(socket, session.request({ ":method": "POST" }, { endStream: false }));
  });
  session.on("error", () => server.close());
  server.listen(listener, "127.0.0.1");
  await once(server, "listening");
  return () => {
    server.close();
    session.destroy();
  };
}
