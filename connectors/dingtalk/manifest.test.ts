import assert from "node:assert/strict";
import { test } from "node:test";
import { dingtalkConnector } from "./index.ts";

test("the configuration names the console, the robot's receiving address, the permissions and each credential", () => {
  const manifest = dingtalkConnector().manifest({ appName: "Workspace", requestUrl: "https://workspace.example.test/workspace-api/chat-platforms/dingtalk/dingtestrobot/events" });
  assert.equal(manifest.console, "https://open-dev.dingtalk.com");
  assert.deepEqual(manifest.robot, { name: "Workspace", receiving: { mode: "http", address: "https://workspace.example.test/workspace-api/chat-platforms/dingtalk/dingtestrobot/events" }, publish: "required" });
  assert.deepEqual(manifest.credentials, { clientId: "Client ID", clientSecret: "Client Secret", robotCode: "RobotCode" });
  assert.ok(Array.isArray(manifest.permissions) && manifest.permissions.length === 3);
  // Before the robot code is entered the address is not known, and the rest still applies.
  assert.deepEqual(dingtalkConnector().manifest({ appName: "Workspace" }).robot, { name: "Workspace", receiving: { mode: "http" }, publish: "required" });
  for (const requestUrl of ["http://workspace.example.test/events", "https://user:pass@workspace.example.test/events", "https://workspace.example.test/events#x", "not a url"]) {
    assert.throws(() => dingtalkConnector().manifest({ appName: "Workspace", requestUrl }));
  }
});
