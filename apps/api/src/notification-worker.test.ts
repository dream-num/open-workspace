import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { Config } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

type Setup = { endpoints: Record<string, string>; values: Record<string, string>; secrets: Record<string, string> };
type WorkerSetup = { config: Config; endpoints: Setup["endpoints"]; administrator: Headers };

if (process.argv.includes("--notification-worker")) {
  const [setup] = await once(process, "message") as [WorkerSetup];
  // Establish this child process's fixture endpoints before its first queue poll.
  const configuring = await compose({ ...setup.config, worker: "off" });
  try {
    const response = await configuring.app.inject({ method: "POST", url: "/workspace-api/capabilities/notificationsfixture.push.point",
      headers: { ...setup.administrator, host: "127.0.0.1:4999" }, payload: { endpoints: setup.endpoints } });
    assert.equal(response.statusCode, 200);
  } finally { await configuring.close(); }
  const worker = await compose({ ...setup.config, worker: "only" });
  process.send!("ready");
  await once(process, "disconnect");
  await worker.close();
} else {
  for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a standalone worker delivers a notification queued by an API-only server`, { timeout: 45_000 }, async (context) => {
    const provider = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/push-services.mjs", import.meta.url))],
      { stdio: ["ignore", "pipe", "inherit"] });
    context.after(() => { provider.kill(); });
    const lines = createInterface({ input: provider.stdout });
    const [first] = await once(lines, "line");
    const base = `http://127.0.0.1:${JSON.parse(first).port}`;
    const setup = await (await fetch(`${base}/stub/setup`)).json() as Setup;
    const pushes = async () => (await (await fetch(`${base}/stub/pushes`)).json()) as { token: string; title: string }[];
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const api = await accountsServer(context, {
      WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,localization,admin,notifications,notificationsfixture",
      WORKSPACE_WORKER: "off", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) context.after(() => pg.stop()); });
    const owner = await api.person("ada", "owner");
    const bob = await api.person("bob", "member");
    const phone = await api.app("Workspace phone", bob);
    for (const [key, value] of Object.entries({ ...setup.values, ...setup.secrets }).filter(([key]) => key.startsWith("notifications.fcm."))) {
      assert.equal((await api.capability("admin.setting.change", { key, value, expectedVersion: 0 }, owner)).status, 200);
    }
    const token = "test-fcm-worker";
    const registered = await api.capability("notifications.device.register", { service: "fcm", token, appId: "org.example.workspace" }, phone.headers);
    assert.equal(registered.status, 200);
    const response = await api.capability("notificationsfixture.meeting.invite", {
      users: ["bob"], title: "Review", start: "2026-11-24T01:00:00.000Z", key: "separate-worker",
    }, owner);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const [task] = await api.database.work.tasks.list({ queue: "notifications.push", states: ["queued"], limit: 10 });
    assert.equal(task?.kind, "notifications.push.send");
    assert.deepEqual(await pushes(), []);

    const child = fork(fileURLToPath(import.meta.url), ["--notification-worker"], { execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
      // Loading the module registry and configuring the fixture are setup. Keep the separate
      // delivery deadline below and bound startup by the existing test timeout.
      const ready = once(child, "message", { signal: context.signal });
      child.send({ config: api.config, administrator: owner, endpoints: setup.endpoints } satisfies WorkerSetup);
      const [signal] = await Promise.race([ready, exited]);
      assert.equal(signal, "ready");
      const deadline = Date.now() + 10_000;
      while ((await api.database.work.tasks.get(task.id))?.state !== "done" && Date.now() < deadline) await delay(50);
      assert.equal((await api.database.work.tasks.get(task.id))?.state, "done");
      assert.deepEqual((await pushes()).map(p => [p.token, p.title]), [[token, "ada invited you to Review"]]);
    } finally {
      if (child.connected) child.disconnect();
      const deadline = setTimeout(() => child.kill(), 2000);
      try { await exited; } finally { clearTimeout(deadline); }
    }
  });
}
