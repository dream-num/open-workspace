import assert from "node:assert/strict";
import { test } from "node:test";
import { createBusNetwork } from "../bus/bus.ts";
import { createCache, createNotices, noticeTopics, readSettingNotice, settingNotice } from "../bus/notices.ts";
import { loadDeployment } from "./loader.ts";
import { memoryConfig } from "./memory.ts";
import { sealedSecrets } from "./secrets.ts";
import { createConfiguration } from "./service.ts";
import type { ServerConfigDefinition } from "./values.ts";

/* A changed setting told to every machine (N3), so that the copies they keep of it are dropped. */

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a changed setting is told to every machine with its organization, so that their copies of it are dropped", async () => {
  const definition: ServerConfigDefinition = { key: "notes.limit", version: 1, type: "number", label: "Limit", description: "A limit.", default: 1, scopes: ["organization"], effect: "live" };
  const network = createBusNetwork();
  const repository = memoryConfig();
  const machine = (name: string) => {
    const notices = createNotices(network.connect(), { node: name });
    const configuration = createConfiguration({ definitions: [definition], deployment: loadDeployment([definition], {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)), notices });
    const cache = createCache({
      notices, topic: noticeTopics.settings, ttlMs: 60_000,
      load: async (organization) => await configuration.value<number>(definition.key, { organization }),
      keysOf: (key) => { const told = readSettingNotice(key); return told.key !== definition.key ? [] : told.organization ? [told.organization] : "all"; },
    });
    return { configuration, cache, notices };
  };
  const [first, second] = [machine("first"), machine("second")];
  const heard: string[] = [];
  second.notices.on(noticeTopics.settings, (key) => heard.push(String(key)));
  assert.equal(await first.cache.get("acme"), 1);
  assert.equal(await second.cache.get("acme"), 1);
  await first.configuration.change(definition.key, "organization", { organization: "acme" }, { value: 5, expectedVersion: 0, actor: "ada" });
  assert.equal(await first.cache.get("acme"), 5);
  await settle();
  assert.equal(await second.cache.get("acme"), 5);
  assert.ok(heard.includes(settingNotice(definition.key, "acme")), "told after the change, and again once it committed");
  assert.deepEqual(readSettingNotice(settingNotice("x.y")), { key: "x.y" });
});
