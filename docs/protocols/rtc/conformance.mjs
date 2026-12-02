// Standalone Node conformance runner. Native projects can also read the two JSON sessions directly.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

function expand(value, bindings) {
  if (typeof value === "string" && Object.hasOwn(bindings, value)) return bindings[value];
  if (Array.isArray(value)) return value.map(item => expand(item, bindings));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, bindings)]));
  return value;
}

function matches(actual, expected, path) {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    assert.ok(actual && typeof actual === "object", path);
    for (const [key, value] of Object.entries(expected)) matches(actual[key], value, path + "." + key);
  } else assert.deepEqual(actual, expected, path);
}

/** Exchange one correlated request with a client or server under test. Additive response fields are permitted. */
export async function verifySession(fixture, joined, exchange) {
  const { callId, endpointId, mediaEpoch, grant } = joined;
  const bindings = { "$grant": grant, "$callId": callId, "$mediaEpoch": mediaEpoch };
  for (const [index, step] of fixture.exchanges.entries()) {
    const request = { version: step.version ?? fixture.version, requestId: "r" + index, operationId: "op" + index, callId, endpointId, mediaEpoch,
      method: step.method, payload: expand(step.payload, bindings) };
    const reply = await exchange(request);
    matches(reply, { version: fixture.version, requestId: request.requestId, method: request.method, ...expand(step.expect, bindings) }, step.method);
    assert.equal("error" in reply, "error" in step.expect, step.method + " outcome");
    assert.equal("result" in reply, "result" in step.expect, step.method + " outcome");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [fixturePath, transcriptPath] = process.argv.slice(2);
  if (!fixturePath || !transcriptPath) throw Error("Usage: node conformance.mjs v1.json captured-answers.json");
  const read = async path => JSON.parse(await readFile(path, "utf8"));
  const fixture = await read(fixturePath), transcript = await read(transcriptPath);
  assert.equal(transcript.protocol, fixture.protocol, "negotiated WebSocket subprotocol");
  assert.equal(transcript.replies.length, fixture.exchanges.length, "reply count");
  let index = 0;
  await verifySession(fixture, { ...transcript.joined, grant: "" }, () => transcript.replies[index++]);
  console.log(fixture.protocol + " passed " + index + " exchanges");
}
