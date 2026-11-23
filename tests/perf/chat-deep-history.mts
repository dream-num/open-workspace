/*
 * On-demand CAT-27 deep history. Start the same disposable released Tuwunel
 * and build the same client as tests/perf/chat-deployment.mts. The seed uses
 * the real Matrix provider to store each body and the workspace repository to
 * index the corresponding event. Timed reads go through ordinary Chat routes.
 * CHAT_HISTORY_MESSAGES defaults to 100000. To reuse the same local test data
 * after an interruption, set CHAT_HISTORY_DIR to an empty directory and keep
 * both it and the disposable Tuwunel data directory between invocations.
 * CHAT_HISTORY_SEED_ONLY=N prepares at most N more real events, then exits. Run
 * again without that variable to verify the full history, after any seed runs.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { accountsServer, PAGE } from "../../apps/api/src/testing.ts";
import { matrixProvider } from "../../modules/chat/server/providers/matrix.ts";

const total = Number(process.env.CHAT_HISTORY_MESSAGES ?? 100_000);
assert.ok(Number.isSafeInteger(total) && total >= 200 && total <= 100_000 && total % 50 === 0);
const seedOnly = process.env.CHAT_HISTORY_SEED_ONLY === undefined ? null : Number(process.env.CHAT_HISTORY_SEED_ONLY);
if (seedOnly !== null) assert.ok(process.env.CHAT_HISTORY_DIR && Number.isSafeInteger(seedOnly) && seedOnly > 0);
const batchSize = 32;
const pageSize = 50;

test(seedOnly === null ? "page a real Matrix-backed Chat history" : "prepare part of the Matrix history fixture", async context => {
  const url = new URL(process.env.WORKSPACE_CHAT_MATRIX_URL ?? "http://127.0.0.1:13313");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(process.env.WORKSPACE_TEST_MATRIX, "tuwunel");
  const jwtKey = "only-for-tests-chat-key";
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_CHROME });
  context.after(() => browser.close());
  const checkpoint = process.env.CHAT_HISTORY_DIR;
  if (checkpoint) {
    await mkdir(checkpoint, { recursive: true });
    const marker = join(checkpoint, "chat-history-fixture.txt");
    if (!(await readdir(checkpoint)).length) await writeFile(marker, "CAT-27 deep history v1\n", { flag: "wx" });
    assert.equal(await readFile(marker, "utf8"), "CAT-27 deep history v1\n");
  }
  const setup = await accountsServer(context, {
    ...(checkpoint ? { WORKSPACE_DATA: checkpoint } : {}),
    WORKSPACE_WEB_ROOT: resolve("dist"), WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    WORKSPACE_CHAT_MATRIX_URL: url.origin, WORKSPACE_CHAT_MATRIX_JWT_KEY: jwtKey, WORKSPACE_WORKER: "off",
  });
  const writer = await setup.person("writer", "member", "default", 7_200_000);
  const reader = await setup.person("reader", "member", "default", 7_200_000);
  await setup.server.app.listen({ port: Number(new URL(PAGE).port), host: "127.0.0.1" });
  let [conversation] = (await setup.database.chat.allConversations("default", 5)).filter(room => room.name === "Deep history");
  if (!conversation) {
    const created = await setup.capability("chat.conversation.create", { kind: "space", name: "Deep history", people: ["reader"] }, writer);
    assert.equal(created.status, 200);
    conversation = (await setup.database.chat.conversation("default", created.body.id))!;
  }
  assert.ok(conversation?.room);
  const room = conversation.room;
  const provider = matrixProvider(async () => ({
    url: url.origin, jwtKey, issuer: "open-workspace", audience: "open-workspace-chat",
  }));
  context.after(() => provider.close());

  // The separate sender instance leaves the API instance's provider read cache cold.
  const [last] = await setup.database.chat.timeline("default", conversation.id, { thread: "", from: 0, limit: 1, order: "desc" });
  const seeded = last?.notice ? 0 : Math.max(0, (last?.position ?? 1) - 1);
  assert.ok(seeded <= total, "existing fixture exceeds requested history size");
  if (seeded && last) {
    const existing = (await provider.read("default", room, [last.eventId])).get(last.eventId);
    assert.ok(existing?.type === "message" && existing.message.text === "Deep history " + seeded, "checkpoint requires the same Matrix data");
  }
  console.log("Starting from indexed messages", seeded);
  const target = seedOnly === null ? total : Math.min(total, seeded + seedOnly);
  for (let first = seeded; first < target; first += batchSize) {
    const batch = await Promise.all(Array.from({ length: Math.min(batchSize, target - first) }, async (_, n) => {
      const number = first + n + 1;
      const id = "deep-history-" + number;
      const message = { id, text: "Deep history " + number, files: [], mentions: [], everyone: false };
      const event = await provider.send("default", room, "writer", message, id);
      return { id, ...event };
    }));
    await setup.database.chat.atomically(async store => {
      for (const event of batch) {
        const position = await store.nextPosition("default");
        await store.putMessage({ workspace: "default", conversation: conversation.id, id: event.id,
          eventId: event.eventId, position, thread: "", sender: "writer", sentAt: event.at, mentions: [], files: [], everyone: false });
        conversation.lastPosition = position;
        conversation.lastActivityAt = event.at;
      }
      await store.putConversation(conversation);
    });
    if (Math.floor(first / 10_000) < Math.floor((first + batch.length) / 10_000) || first + batch.length === target) console.log("Indexed Matrix events", first + batch.length);
  }

  if (seedOnly !== null) {
    console.log("Prepared fixture", target, "of", total, "messages");
    return;
  }
  const ui = await browser.newContext();
  await ui.addCookies([{ name: "ow_session", value: reader.cookie.slice("ow_session=".length), url: PAGE }]);
  const page = await ui.newPage();
  const started = performance.now();
  await page.goto(PAGE + "/#/chat/c/" + conversation.id);
  await page.getByText("Deep history " + total, { exact: true }).waitFor();
  const initialRender = performance.now() - started;
  const browserPages = [];
  for (let turn = 1; turn <= 3; turn++) {
    const start = performance.now();
    await page.getByRole("button", { name: "Load earlier messages" }).click();
    await page.getByText("Deep history " + (total - (turn + 1) * pageSize + 1), { exact: true }).waitFor();
    browserPages.push(performance.now() - start);
  }
  console.log("CHAT_HISTORY_BROWSER", JSON.stringify({ total, initialRender, earlierPageMs: browserPages }));
  await ui.close();

  const durations: number[] = [];
  let expected = total;
  let before: number | undefined;
  while (expected > 0) {
    const start = performance.now();
    const response = await fetch(PAGE + "/workspace-api/capabilities/chat.message.list", {
      method: "POST", headers: { ...reader, "content-type": "application/json"},
      body: JSON.stringify({ conversation: conversation.id, before, limit: pageSize }),
      signal: AbortSignal.timeout(120_000),
    });
    const result = await response.json();
    durations.push(performance.now() - start);
    assert.equal(response.status, 200);
    assert.equal(result.messages.length, pageSize);
    for (const message of result.messages.toReversed()) {
      assert.equal(message.text, "Deep history " + expected);
      assert.ok(!message.unavailable);
      expected--;
    }
    before = result.messages[0].position;
    if (durations.length % 500 === 0) console.log("Verified pages", durations.length);
  }
  const sorted = durations.toSorted((left, right) => left - right);
  console.log("CHAT_HISTORY_API", JSON.stringify({ total, pages: sorted.length,
    pageSize, p95Ms: sorted[Math.ceil(0.95 * sorted.length) - 1], maxMs: sorted.at(-1) }));
});
