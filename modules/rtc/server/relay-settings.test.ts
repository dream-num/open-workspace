import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { currentRelays, relayInstallation } from "./relay-settings.ts";
import { rtcSettings } from "./settings.ts";

test("a rotated TURN key reaches a new call only with its address and lifetime", async () => {
  const before = randomBytes(32).toString("hex"), after = randomBytes(32).toString("hex");
  const configuration = await memoryConfiguration(rtcSettings, { WORKSPACE_RTC_TURN_URLS: "turn:old.example", WORKSPACE_RTC_TURN_SECRET: before });
  let rotate = true;
  const result = await currentRelays({ ...configuration, async secret(key, at) {
    if (rotate) {
      rotate = false;
      await configuration.changeMany("installation", relayInstallation, [
        { key: "rtc.turnUrls", value: ["turn:new.example"], expectedVersion: 0, actor: "operator" },
        { key: "rtc.turnSecret", value: after, expectedVersion: 0, actor: "operator" },
        { key: "rtc.turnCredentialSeconds", value: 300, expectedVersion: 0, actor: "operator" },
      ]);
    }
    return configuration.secret(key, at);
  } });
  assert.deepEqual(result, { urls: ["turn:new.example"], lifetime: 300, secret: after });
});
