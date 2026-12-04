import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets, secretKey } from "@open-workspace/server-core/config/secrets";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { allowanceCapabilitiesOf, allowanceDenied, allowanceKeys, allowanceLimitFor, allowanceRefused, allowanceSettings, allowanceWindow } from "./allowances.ts";
import { createCalls, type DeclaredUse } from "./calls.ts";
import { memoryModels } from "./memory.ts";
import { organizationPolicy, policySettings } from "./policy.ts";
import type { Provider } from "./providers/index.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
 * Unit tests for per-person AI allowances (BP19; GEN-013, GEN-014, GEN-AT-11): period bounds, refusal details,
 * concurrency safety, failure release, per-person and per-organization isolation, and clock rollover.
 */

test("allowanceWindow computes UTC month and day bounds and formatted reset dates", () => {
  const dec = allowanceWindow("month", Date.UTC(2026, 11, 15, 18, 30, 0));
  assert.equal(dec.periodStart, Date.UTC(2026, 11, 1));
  assert.equal(dec.resetsAt, Date.UTC(2027, 0, 1));
  assert.equal(dec.resetDate, "2027-01-01");
  assert.equal(dec.resetDay, "January 1, 2027");

  const leap = allowanceWindow("month", Date.UTC(2028, 1, 29, 23, 59, 59));
  assert.equal(leap.resetsAt, Date.UTC(2028, 2, 1));
  assert.equal(leap.resetDate, "2028-03-01");
  assert.equal(leap.resetDay, "March 1, 2028");

  const day = allowanceWindow("day", Date.UTC(2026, 11, 31, 23, 0, 0));
  assert.equal(day.periodStart, Date.UTC(2026, 11, 31));
  assert.equal(day.resetsAt, Date.UTC(2027, 0, 1));
  assert.equal(day.resetDate, "2027-01-01");
  assert.equal(day.resetDay, "January 1, 2027");
});

test("allowanceRefused names the allowance, its number and the UTC reset day in message and detail", () => {
  const error = allowanceRefused("docStyleImitation", 1, 1, Date.UTC(2026, 11, 10, 9, 0, 0));
  assert.equal(error.code, "rate_limited");
  assert.equal(allowanceDenied(error), true);
  assert.match(error.message, /Imitate document formatting or writing style/);
  assert.match(error.message, /1 per month/);
  assert.match(error.message, /January 1, 2027/);
  assert.deepEqual(error.toBody().detail, {
    state: "allowance",
    allowance: "docStyleImitation",
    name: "Imitate document formatting or writing style",
    period: "month",
    limit: 1,
    used: 1,
    periodStart: Date.UTC(2026, 11, 1),
    resetsAt: Date.UTC(2027, 0, 1),
    resetDate: "2027-01-01",
    providerContacted: false,
  });
});

async function harness(startAt: number) {
  let clock = startAt;
  const now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), "models-allowances-"));
  const repository = memoryModels();
  const secrets = sealedSecrets(memoryConfig(), secretKey(undefined, join(dir, "secret.key")));
  const configuration = createConfiguration({ definitions: [...policySettings], deployment: { values: new Map(), unknown: [] }, repository: memoryConfig(), secrets, now });
  const tasks = createTasks({ repository: memoryTasks(), now });
  const uses = new Map<string, DeclaredUse>([
    ["office.draft", { module: "office", declaration: { id: "office.draft", kind: "chat", label: "Generated presentations", description: "Drafts content.", sends: ["typed", "documents"] } }],
    ["office.picture", { module: "office", declaration: { id: "office.picture", kind: "image", label: "Illustrations", description: "Draws pictures.", sends: ["typed"] } }],
  ]);

  let callsMade = 0;
  let releaseProvider: (() => void) | undefined;
  let failNext = false;
  const provider: Provider = {
    async listModels() { return []; },
    async generate() {
      callsMade += 1;
      if (releaseProvider) {
        await new Promise<void>((resolve) => {
          const prev = releaseProvider;
          releaseProvider = () => { prev?.(); resolve(); };
        });
      }
      if (failNext) {
        failNext = false;
        throw new Error("Simulated upstream 500");
      }
      return { text: "Drafted", toolCalls: [], finish: "stop", usage: { inputTokens: 10, outputTokens: 20 } };
    },
    async embed() { return { embeddings: [], inputTokens: 0 }; },
  };
  const drawing = {
    async draw() {
      callsMade += 1;
      return { bytes: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" };
    },
  };

  await repository.putConnection({
    id: "c1", name: "Stub", preset: "openai-compatible", address: "http://127.0.0.1:9/v1", private: true,
    limits: { concurrency: 4, timeoutMs: 10_000 }, enabled: true, version: 1, createdAt: clock, changedAt: clock, changedBy: "ada",
  });
  await repository.putModel({ connection: "c1", model: "gpt-4.1", name: "GPT-4.1", capabilities: ["chat", "structured-output"], corrected: false, enabled: true });
  await repository.putModel({ connection: "c1", model: "gpt-image-1", name: "GPT Image 1", capabilities: ["image"], corrected: false, enabled: true });
  for (const workspace of ["org-a", "org-b"]) {
    await repository.putUse({ workspace, use: "office.draft", enabled: true, model: { connection: "c1", model: "gpt-4.1" }, fallbacks: [], version: 1, changedAt: clock, changedBy: "ada" });
    await repository.putUse({ workspace, use: "office.picture", enabled: true, model: { connection: "c1", model: "gpt-image-1" }, fallbacks: [], version: 1, changedAt: clock, changedBy: "ada" });
  }

  const policy = organizationPolicy({ configuration, repository, now });
  const calls = createCalls({
    repository, secrets, tasks, uses, runsQueues: true, policy, now, waitMs: { interactive: 500, batch: 500 },
    providerFor: () => provider,
    drawingFor: () => drawing,
    allowanceLimit: (context, allowance, at) => allowanceLimitFor(configuration, context.workspace, allowance, at),
  });
  tasks.start(10);
  const statusCap = allowanceCapabilitiesOf({ configuration, repository, now })[0];

  const actor = (id: string, workspace = "org-a"): ExecutionContext => ({
    workspace, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `req-${Math.random()}`,
  });

  return {
    configuration, repository, calls, statusCap, actor,
    callsMade: () => callsMade,
    setClock: (value: number) => { clock = value; },
    holdNext: () => { releaseProvider = () => {}; },
    release: () => { const fn = releaseProvider; releaseProvider = undefined; fn?.(); },
    failNext: () => { failNext = true; },
    stop: async () => { const fn = releaseProvider; releaseProvider = undefined; fn?.(); await tasks.stop(); },
  };
}

test("enforces monthly and daily allowances per person and organization, handles concurrency, failures and clock rollover", async (t) => {
  const h = await harness(Date.UTC(2026, 11, 10, 12, 0, 0));
  t.after(() => h.stop());
  const ada = h.actor("ada", "org-a");
  const bob = h.actor("bob", "org-a");
  const clara = h.actor("clara", "org-b");

  // Lower docStyleImitation allowance to 1 for org-a; org-b stays at default 30.
  await h.configuration.change(allowanceKeys.docStyleImitation, "organization", { organization: "org-a" }, { value: 1, expectedVersion: 0, actor: "ada" });

  // Failed attempt does not burn Ada's allowance.
  h.failNext();
  await assert.rejects(() => h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "hi" }], allowance: "docStyleImitation" }, ada));
  assert.equal(h.callsMade(), 1);

  // Two concurrent requests from Ada with limit 1: only one contacts the provider and succeeds; the other is refused.
  h.holdNext();
  const p1 = h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "one" }], allowance: "docStyleImitation" }, ada);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const p2 = h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "two" }], allowance: "docStyleImitation" }, ada);
  await assert.rejects(() => p2, (error: unknown) => isWorkspaceError(error) && allowanceDenied(error) && /1 per month/.test(error.message) && /January 1, 2027/.test(error.message));
  h.release();
  await p1;
  assert.equal(h.callsMade(), 2);

  // Subsequent request in the same month is refused immediately without contacting the provider.
  await assert.rejects(
    () => h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "three" }], allowance: "docStyleImitation" }, ada),
    (error: unknown) => isWorkspaceError(error) && error.code === "rate_limited" && /Imitate document formatting or writing style/.test(error.message),
  );
  assert.equal(h.callsMade(), 2);

  // Plain generate without allowance still works for Ada.
  await h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "plain" }] }, ada);
  assert.equal(h.callsMade(), 3);

  // Bob in org-a has his own allowance; Clara in org-b still has 30.
  await h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "bob" }], allowance: "docStyleImitation" }, bob);
  const claraStatus = await h.statusCap.run({ allowance: "docStyleImitation" }, clara) as { allowances: { limit: number; used: number; remaining: number; resetDate: string }[] };
  assert.deepEqual(claraStatus.allowances[0], {
    id: "docStyleImitation", setting: allowanceKeys.docStyleImitation, name: "Imitate document formatting or writing style",
    period: "month", limit: 30, used: 0, remaining: 30,
    periodStart: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1), resetDate: "2027-01-01",
  });

  // Image draw automatically applies imageGeneration monthly allowance.
  await h.configuration.change(allowanceKeys.imageGeneration, "organization", { organization: "org-a" }, { value: 1, expectedVersion: 0, actor: "ada" });
  await h.calls.service.draw({ use: "office.picture", prompt: "A red barn" }, ada);
  await assert.rejects(
    () => h.calls.service.draw({ use: "office.picture", prompt: "A blue barn" }, ada),
    (error: unknown) => isWorkspaceError(error) && allowanceDenied(error) && /Image generation/.test(error.message) && /1 per month/.test(error.message),
  );

  // Advance clock into January 2027: Ada's monthly allowances reset!
  h.setClock(Date.UTC(2027, 0, 1, 0, 0, 1));
  await h.calls.service.generate({ use: "office.draft", messages: [{ role: "user", content: "jan" }], allowance: "docStyleImitation" }, ada);
  await h.calls.service.draw({ use: "office.picture", prompt: "A winter barn" }, ada);
});
