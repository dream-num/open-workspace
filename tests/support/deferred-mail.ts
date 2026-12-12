import assert from "node:assert/strict";
import { once } from "node:events";
import type { Socket } from "node:net";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";

/** Give one reserved test domain a loopback SMTP peer which defers its recipient. Every other route stays local. */
export async function deferredMail(t: TestContext, origin: string, secret: string) {
  const domain = "feedback.openworkspace.test";
  const sockets = new Set<Socket>();
  let attempts = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("220 feedback.openworkspace.test ESMTP\r\n");
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    // A peer can disconnect after sending a command. Readline forwards the socket error.
    lines.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") throw error;
      lines.close();
    });
    lines.on("line", line => {
      if (/^RCPT TO:<receiver@feedback\.openworkspace\.test>/i.test(line)) {
        attempts++;
        socket.write("451 4.3.0 Temporary test delay\r\n");
      } else if (/^QUIT$/i.test(line)) {
        socket.end("221 Goodbye\r\n");
      } else if (/^(EHLO |HELO |MAIL FROM:|RSET$)/i.test(line)) {
        socket.write("250 OK\r\n");
      } else {
        socket.write("502 Unsupported command\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const local = server.address();
  assert.ok(local && typeof local === "object");
  const headers = { authorization: "Basic " + Buffer.from("admin:" + secret).toString("base64"), "content-type": "application/json" };
  async function set(method: string, args: object) {
    const response = await fetch(origin + "/jmap/", { method: "POST", headers, signal: AbortSignal.timeout(10_000), body: JSON.stringify({
      using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls: [[method, args, "test"]],
    }) });
    assert.equal(response.status, 200);
    const { methodResponses } = await response.json();
    const [name, value] = methodResponses[0];
    assert.equal(name, method);
    assert.deepEqual(Object.keys(value.notCreated ?? {}), [], method);
    assert.deepEqual(Object.keys(value.notUpdated ?? {}), [], method);
    return value;
  }
  const made = await set("x:Domain/set", { create: { hold: { name: domain } } });
  await set("x:Account/set", { create: { receiver: { "@type": "User", name: "receiver", domainId: made.created.hold.id } } });
  await set("x:MtaRoute/set", { create: { peer: { "@type": "Relay", name: "fixture-retry", host: "127.0.0.1", port: local.port, protocol: "smtp", implicitTls: false } } });
  await set("x:MtaOutboundStrategy/set", { update: { singleton: { route: {
    match: { 0: { if: "rcpt_domain == '" + domain + "'", then: "'fixture-retry'" } }, else: "'local'",
  } } } });
  return { address: "receiver@" + domain, attempts: () => attempts };
}
