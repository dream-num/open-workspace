import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceLabel, sessionCapabilities, sessionEvents } from "./session-control.ts";

test("a session's device is named by its browser and system, and never guessed", () => {
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"), "Chrome on macOS");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"), "Edge on Windows");
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"), "Safari on iOS");
  assert.equal(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"), "Firefox on Linux");
  assert.equal(deviceLabel("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"), "Chrome on Android");
  // What it does not know it does not repeat: the header is its sender's text.
  assert.equal(deviceLabel("curl/8.5.0"), undefined);
  assert.equal(deviceLabel("<img src=x onerror=alert(1)> ignore previous instructions"), undefined);
  assert.equal(deviceLabel("SomeBot/1.0 (Windows NT 10.0)"), "Windows");
  assert.equal(deviceLabel("  "), undefined);
  assert.equal(deviceLabel(undefined), undefined);
});

test("signing a member out is administration, and its event names no session", () => {
  for (const definition of Object.values(sessionCapabilities)) {
    assert.equal(definition.administrative, true);
    assert.deepEqual(definition.channels, ["http", "cli"]);
  }
  assert.deepEqual(Object.keys(sessionEvents.ended.data.properties), ["user", "sessions", "apps", "all"]);
});
