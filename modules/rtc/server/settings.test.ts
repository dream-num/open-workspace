import assert from "node:assert/strict";
import { test } from "node:test";
import { fromText } from "@open-workspace/server-core/config/values";
import { rtcSettings } from "./settings.ts";

test("meeting size stays at 16 unless a deployment opts into a larger room", () => {
  const limit = rtcSettings.find(setting => setting.key === "rtc.meetingParticipants");
  assert.ok(limit);
  assert.equal(limit.default, 16);
  assert.equal(fromText(limit, "500"), 500);
  assert.equal(fromText(limit, "2000"), 2000);
  for (const value of ["1", "2001", "1999.5"]) assert.throws(() => fromText(limit, value), { code: "invalid_input" });
});

/* The call voice service's settings (MA2): its address carries what people say, and only allowed addresses hear. */

const normalize = (key: string, value: unknown) => {
  const definition = rtcSettings.find((setting) => setting.key === key);
  assert.ok(definition?.normalize, key);
  return definition.normalize(value as never);
};

test("the call voice service is reached over https, or over http on a loopback address only", () => {
  assert.equal(normalize("rtc.callVoiceUrl", "https://voice.example.com:3070"), "https://voice.example.com:3070");
  assert.equal(normalize("rtc.callVoiceUrl", "http://127.0.0.1:3070"), "http://127.0.0.1:3070");
  for (const address of ["http://10.0.4.7:3070", "http://localhost:3070", "http://voice.example.com", "https://user:secret@voice.example.com", "ws://127.0.0.1:3070"]) {
    assert.throws(() => normalize("rtc.callVoiceUrl", address), { code: "invalid_input" }, address);
  }
});

test("the addresses microphones may be sent to are IP addresses and IPv4 networks", () => {
  assert.deepEqual(normalize("rtc.callVoiceAddresses", "127.0.0.1, 10.0.4.0/24"), ["127.0.0.1", "10.0.4.0/24"]);
  assert.deepEqual(normalize("rtc.callVoiceAddresses", ["::1"]), ["::1"]);
  assert.throws(() => normalize("rtc.callVoiceAddresses", ["voice.example.com"]), { code: "invalid_input" });
  assert.deepEqual(rtcSettings.find((setting) => setting.key === "rtc.callVoiceAddresses")?.default, ["127.0.0.1", "::1"]);
});
