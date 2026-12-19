import assert from "node:assert/strict";
import { test } from "node:test";
import { agentPersonaIds } from "@open-workspace/core/agent-face";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Shared agents label each registered writing style and the admin page in both catalogs", () => {
  for (const catalog of [english, chinese]) {
    for (const persona of agentPersonaIds) assert.ok(catalog[`identity.shared.${persona}`]);
    assert.ok(catalog["identity.admin.identity.sharedagents.name"]);
  }
});

test("The identity pages' Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate the pages' names in the console's navigation, whose English is kept beside them in code.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.ok(id === "identity.app.connect.name" || id === "identity.app.agents.name" || id === "identity.app.security.name" || id === "identity.app.platform-link.name" || id === "identity.app.requests.name" || id === "identity.app.platform-task.name" || /^identity\.admin\./.test(id), id);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("Linked chat accounts and both connection methods have localized platform and credential names", () => {
  for (const catalog of [english, chinese]) {
    for (const platform of ["slack", "feishu", "lark", "dingtalk", "discord", "teams", "googlechat", "wecom"] as const) {
      assert.ok(catalog[`identity.platformName.${platform}`]);
    }
    for (const platform of ["slack", "feishu", "lark"] as const) {
      const fields = platform === "slack" ? ["appToken", "botToken", "signingSecret"] : ["appId", "appSecret", "verificationToken", "encryptKey"];
      for (const field of fields) assert.ok(Object.hasOwn(catalog, `identity.platformCredential.${platform}.${field}`));
    }
  }
});
