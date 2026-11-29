import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { Agent } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { addressForm, addressKind, checkAddress, newSecret, retryAfter, send, sendPublic, sign, signedHeaders, verify } from "./webhooks.ts";

/* Signing by Standard Webhooks, and where deliveries may go (decision 0038). */

const rules = { privateNetworks: false, loopback: false };
const refused = (pattern: RegExp) => (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input" && pattern.test(error.message);

test("signatures match the Standard Webhooks reference, and a receiver tells a changed body or an old delivery", () => {
  // The example of the specification's reference libraries.
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  assert.equal(sign(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, "{\"test\": 2432232314}"), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");

  const mine = newSecret();
  assert.match(mine, /^whsec_[A-Za-z0-9+/]{43}=$/);
  const at = 1_800_000_000;
  const body = JSON.stringify({ specversion: "1.0", id: "e1", type: "files.file.created" });
  const headers = signedHeaders([mine], "e1", at, body);
  assert.equal(headers["content-type"], "application/cloudevents+json; charset=utf-8");
  assert.equal(headers["webhook-id"], "e1");
  assert.equal(verify(mine, headers, body, at * 1000), true);
  assert.equal(verify(mine, headers, body.replace("created", "deleted"), at * 1000), false, "a changed body fails the check");
  assert.equal(verify(mine, { ...headers, "webhook-id": "e2" }, body, at * 1000), false, "so does another id");
  assert.equal(verify(mine, headers, body, (at + 301) * 1000), false, "and a delivery more than five minutes old");
  assert.equal(verify(newSecret(), headers, body, at * 1000), false, "and another secret");

  // During a rotation both secrets sign, and either checks.
  const next = newSecret();
  const both = signedHeaders([next, mine], "e1", at, body);
  assert.equal(both["webhook-signature"].split(" ").length, 2);
  assert.equal(verify(mine, both, body, at * 1000) && verify(next, both, body, at * 1000), true);
});

test("an address is https on the public internet: private networks only where allowed, loopback only for the tests, link-local never", async () => {
  assert.deepEqual(["93.184.215.14", "10.1.2.3", "172.20.0.1", "192.168.1.1", "100.64.0.1", "127.0.0.1", "::1", "169.254.169.254", "0.0.0.0", "224.0.0.1",
    "fe80::1", "fd00::1", "2606:4700::1111", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "64:ff9b::7f00:1", "64:ff9b::5db8:d70e"].map(addressKind),
  ["public", "private", "private", "private", "private", "loopback", "loopback", "local", "local", "local", "local", "private", "public", "private", "local", "loopback", "loopback", "public"]);

  assert.throws(() => addressForm("http://hooks.example.com/in", rules), refused(/must start with https/));
  assert.throws(() => addressForm("https://user:pass@hooks.example.com/in", rules), refused(/no user name or password/));
  assert.throws(() => addressForm("not an address", rules), refused(/not a URL/));
  assert.throws(() => addressForm("http://127.0.0.1:9/in", rules), refused(/https/), "plain HTTP to this machine only for the tests");
  assert.equal(addressForm("http://127.0.0.1:9/in", { ...rules, loopback: true }).port, "9");
  assert.throws(() => addressForm("http://example.com/in", { ...rules, loopback: true }), refused(/https/), "and never elsewhere");

  await assert.rejects(checkAddress("https://10.0.0.5/in", rules), refused(/private network/));
  assert.equal(await checkAddress("https://10.0.0.5/in", { ...rules, privateNetworks: true }), "https://10.0.0.5/in");
  await assert.rejects(checkAddress("https://169.254.169.254/latest", { privateNetworks: true, loopback: true }), refused(/link-local/));
  await assert.rejects(checkAddress("https://[::ffff:127.0.0.1]/in", { privateNetworks: true, loopback: false }), refused(/own machine/));
  await assert.rejects(checkAddress("https://localhost/in", rules), refused(/own machine/), "a name is judged by what it resolves to");
  await assert.rejects(checkAddress("https://no-such-host.invalid/in", rules), refused(/does not resolve/));
});

test("Retry-After is read as seconds or as a date", () => {
  assert.equal(retryAfter("120"), 120_000);
  assert.equal(retryAfter(new Date(10_000 + 30_000).toUTCString(), 10_000), 30_000);
  assert.equal(retryAfter("soon"), undefined);
  assert.equal(retryAfter(undefined), undefined);
});

test("a delivery is one signed POST: the status and Retry-After come back, a refused address is never connected to", async (context) => {
  const seen: { headers: IncomingMessage["headers"]; body: string }[] = [];
  let answer = { status: 204, headers: {} as Record<string, string> };
  const receiver = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      seen.push({ headers: request.headers, body });
      response.writeHead(answer.status, answer.headers).end("whatever the receiver says is not kept");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  context.after(() => receiver.close());
  const address = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks`;
  const secret = newSecret();
  const body = JSON.stringify({ id: "e1" });
  const outgoing = { address, headers: signedHeaders([secret], "e1", Math.floor(Date.now() / 1000), body), body, timeoutMs: 2000, rules: { privateNetworks: false, loopback: true } };

  const delivered = await send(outgoing);
  assert.equal(delivered.status, 204);
  assert.equal(seen[0].body, body);
  assert.equal(verify(secret, seen[0].headers, seen[0].body), true);
  assert.match(String(seen[0].headers["user-agent"]), /^OpenWorkspace-Webhooks\//);

  answer = { status: 503, headers: { "retry-after": "7" } };
  assert.deepEqual([(await send(outgoing)).status, (await send(outgoing)).retryAfterMs], [503, 7000]);

  // Plain HTTP to this machine is the tests' alone; without it, the address is refused before any connection.
  const before = seen.length;
  const refusedAnswer = await send({ ...outgoing, rules: { privateNetworks: true, loopback: false } });
  assert.equal(refusedAnswer.status, undefined);
  assert.match(refusedAnswer.error!, /https/);
  assert.equal(seen.length, before);
  const viaName = await send({ ...outgoing, address: address.replace("127.0.0.1", "localhost").replace("http:", "https:"), rules: { privateNetworks: true, loopback: false } });
  assert.match(viaName.error!, /own machine/, "a name that resolves to this machine is refused when it is looked up");
  assert.equal(seen.length, before);
});

test("an address that does not answer in time fails the attempt", async (context) => {
  const silent = createServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  context.after(() => { silent.closeAllConnections(); silent.close(); });
  const answer = await send({ address: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/`, headers: {}, body: "{}", timeoutMs: 200, rules: { privateNetworks: false, loopback: true } });
  assert.equal(answer.status, undefined);
  assert.match(answer.error!, /did not answer within 0.2 seconds/);
});

test("the outside port permits only bounded requests to public HTTPS addresses", async () => {
  const input = { headers: {}, body: "{}", method: "POST", timeoutMs: 100 };
  for (const url of ["http://127.0.0.1/", "https://127.0.0.1/", "https://10.0.0.1/"]) {
    await assert.rejects(sendPublic({ ...input, url }), /public HTTPS/);
  }
  await assert.rejects(sendPublic({ ...input, url: "https://example.com", body: "a".repeat(65537) }), /body limit/);
});

test("the outside port returns a bounded body and retry advice and leaves redirects unfollowed", async t => {
  let count = 0;
  const fixture = createServer((request, response) => {
    count++;
    if (request.url === "/oversize") response.end("x".repeat(65_537));
    else if (request.url === "/redirect") response.writeHead(302, { location: "/redirected" }).end();
    else response.writeHead(429, { "retry-after": "7" }).end('{"ok":false}');
  });
  await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
  t.after(() => { fixture.closeAllConnections(); fixture.close(); });
  // Supply the socket locally so the public transport can be exercised without a network service.
  const port = (fixture.address() as AddressInfo).port;
  t.mock.method(Agent.prototype, "createConnection", () => connect(port, "127.0.0.1"));
  const input = { method: "POST", headers: {}, body: "{}", timeoutMs: 2000 };
  const url = "https://93.184.215.14";
  assert.deepEqual(await sendPublic({ ...input, url }), { status: 429, body: '{"ok":false}', retryAfterMs: 7000 });
  assert.equal((await sendPublic({ ...input, url: url + "/redirect" })).status, 302);
  await assert.rejects(sendPublic({ ...input, url: url + "/oversize" }), /bounded response/);
  assert.equal(count, 3);
});

test("a connector upload streams its approved bytes and rejects a changed digest or size", async t => {
  const bodies: Buffer[] = [];
  let bytesReceived = 0, requests = 0;
  const fixture = createServer(async (request, response) => {
    requests++;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of request) {
        bytesReceived += chunk.length;
        chunks.push(chunk);
      }
      bodies.push(Buffer.concat(chunks));
      response.end("OK");
    } catch { response.destroy(); }
  });
  await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
  t.after(() => { fixture.closeAllConnections(); fixture.close(); });
  const port = (fixture.address() as AddressInfo).port;
  t.mock.method(Agent.prototype, "createConnection", () => connect(port, "127.0.0.1"));
  const bytes = Buffer.from([0, 255, 2, 5, 1]);
  const input = { method: "POST", headers: { "content-type": "application/octet-stream" }, url: "https://93.184.215.14/staged", body: "", timeoutMs: 2000 };
  async function* parts() {
    yield bytes.subarray(0, 2);
    await new Promise(resolve => setTimeout(resolve, 25));
    yield bytes.subarray(2);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await sendPublic({ ...input, upload: { bytes: parts(), size: bytes.length, sha256: digest } })).status, 200);
  assert.deepEqual(bodies, [bytes]);
  // Bind disclosure to the time the verified local bytes actually leave, even for an empty file.
  for (const content of [bytes, Buffer.alloc(0)]) {
    let entered!: () => void, release!: () => void;
    const firstChunk = new Promise<void>(resolve => { entered = resolve; });
    const finishRead = new Promise<void>(resolve => { release = resolve; });
    let allowed = true;
    async function* heldSource() {
      if (content.length) yield content.subarray(0, 2);
      entered();
      await finishRead;
      if (content.length) yield content.subarray(2);
    }
    const pending = sendPublic({ ...input, upload: {
      size: content.length, sha256: createHash("sha256").update(content).digest("hex"), bytes: heldSource(),
      authorize: async () => { if (!allowed) throw new Error("The source no longer permits this copy."); },
    } });
    await firstChunk;
    allowed = false;
    release();
    await assert.rejects(pending, /no longer permits/);
    assert.equal(requests, 1);
    assert.equal(bytesReceived, bytes.length);
  }
  for (const [size, sha256] of [[bytes.length, "0".repeat(64)], [bytes.length - 1, digest], [bytes.length + 1, digest]] as const) {
    await assert.rejects(sendPublic({ ...input, upload: { bytes: parts(), size, sha256 } }));
    assert.deepEqual([requests, bytesReceived], [1, bytes.length], "a rejected file did not open a request or send its prefix");
  }
});
