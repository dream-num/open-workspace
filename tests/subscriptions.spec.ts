import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { startReceiver, verifies } from "./support/receiver";
import { SERVER, startEmpty, tool } from "./support/workspace";

/*
 * Outside programs that subscribe (X1; AGF-004, AGF-005), against the servers playwright.config.ts starts, which let
 * deliveries reach a receiver on this machine (WORKSPACE_TESTING). A program signed in for Grace follows the files
 * made in a folder Ada shares with her; a receiver that was away reads back what it missed; a task asked for with a
 * callback tells it when it ends. Everything goes through the HTTP API and the MCP endpoint, as a program's would.
 */

type Subscription = { id: string; secret: string; state: string; paused?: { reason: string } };
type Task = { id: string; state: string; callback?: { subscription: string; secret?: string } };
type Page = { events: { id: string; subject?: string }[]; cursor?: string; more: boolean };

const capability = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;
async function run<T>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const response = await request.post(capability(id), { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test("a program signed in for Grace follows the files made in Ada's folder: signed, nothing once the folder is not hers, nothing once its access goes (AGT-03)", async ({ browser }) => {
  test.setTimeout(180_000);
  const stamp = Date.now();
  const receiver = await startReceiver();
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  let subscription: Subscription | undefined;
  let programs: BrowserContext | undefined;
  const made: string[] = [];
  try {
    const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
    const folder = await make(ada, "folder", `Plans ${stamp}`);
    made.push(folder);
    await call(ada, "drive.access.grant", { id: folder, subject: { kind: "user", id: graceId }, role: "viewer" });

    // A program without a browser signs in for Grace with a device code she confirms.
    const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
    const client = (await (await grace.request.post(api("oauth/register"), {
      data: { client_name: `Plans watcher ${stamp}`, grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] },
    })).json() as { client_id: string }).client_id;
    const device = await (await grace.request.post(api("oauth/device"), form({ client_id: client, scope: "read write" }))).json() as { device_code: string; user_code: string };
    await visit(grace, "#/device");
    await grace.getByLabel("Enter the code shown on your device").fill(device.user_code);
    await grace.getByRole("button", { name: "Next", exact: true }).click();
    await grace.getByRole("button", { name: /^Allow everything these permissions cover / }).click();
    await expect(grace.getByRole("heading", { name: "You're signed in" })).toBeVisible();
    const { access_token: token } = await (await grace.request.post(api("oauth/token"), form({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: client, device_code: device.device_code,
    }))).json() as { access_token: string };
    programs = await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    const program = programs.request;

    // Over MCP, it subscribes to the files made in the folder. Sending to an outside address is asked of Grace first
    // (AGP-031): she approves the request, and the same call, under the same key, then makes it; the secret is shown once.
    const subscribe = async () => (await (await program.post(`${PAGE}/workspace-api/mcp`, {
      headers: { Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_subscription_create", arguments: {
        address: receiver.url("/plans"), types: ["files.file.created"], resource: { type: "drive.file", id: folder }, idempotencyKey: `plans-${stamp}`,
      } } },
    })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const asked = await subscribe();
    expect(asked.result.isError).toBe(true);
    const request = /Request ([0-9a-f-]{36}) waits for a decision/.exec(asked.result.content[0].text)?.[1];
    expect(request, asked.result.content[0].text).toBeTruthy();
    await call(grace, "workspace.request.get", { id: request });
    await call(grace, "workspace.request.decide", { id: request, decision: "approve" });
    const answer = await subscribe();
    expect(answer.result.isError, answer.result.content[0].text).toBeFalsy();
    subscription = JSON.parse(answer.result.content[0].text) as Subscription;
    expect(subscription.secret).toMatch(/^whsec_/);

    // Ada adds a document: the program receives it, signed, and a body changed on the way would not pass.
    const budget = await make(ada, "doc", `Budget ${stamp}`, folder);
    made.push(budget);
    await expect.poll(() => receiver.at("/plans").length, { timeout: 15_000 }).toBe(1);
    const [delivery] = receiver.at("/plans");
    expect(delivery.headers["content-type"]).toBe("application/cloudevents+json; charset=utf-8");
    expect([delivery.event.type, delivery.event.subject, delivery.headers["webhook-id"]]).toEqual(["files.file.created", budget, delivery.event.id]);
    expect(verifies(subscription.secret, delivery)).toBe(true);
    expect(verifies(subscription.secret, delivery, delivery.body.replace(budget, `${budget}x`))).toBe(false);
    // Its log says so, over HTTP.
    const log = await (await program.post(api("capabilities/workspace.delivery.list"), { data: { subscription: subscription.id } })).json() as { outcome: string; status: number }[];
    expect(log.map((entry) => [entry.outcome, entry.status])).toEqual([["delivered", 204]]);

    // Ada takes the folder back from Grace: nothing more about it reaches the program.
    await call(ada, "drive.access.revoke", { id: folder, subject: { kind: "user", id: graceId } });
    made.push(await make(ada, "doc", `Diary ${stamp}`, folder));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(receiver.at("/plans").length).toBe(1);

    // Shared again while the receiver keeps answering "later": Grace removes the program's access, and what was
    // pending is not delivered.
    await call(ada, "drive.access.grant", { id: folder, subject: { kind: "user", id: graceId }, role: "viewer" });
    receiver.answer(() => ({ status: 503, headers: { "retry-after": "1" } }));
    const pending = await make(ada, "doc", `Pending ${stamp}`, folder);
    made.push(pending);
    await expect.poll(() => receiver.at("/plans").filter((entry) => entry.event.subject === pending).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const grant = (await call<{ grant: string; name: string }[]>(grace, "identity.app.list")).find((entry) => entry.name === `Plans watcher ${stamp}`)!.grant;
    await call(grace, "identity.app.revoke", { grant });
    receiver.answer(() => ({ status: 204 }));
    await expect.poll(async () => (await call<Subscription>(hedy, "workspace.subscription.get", { id: subscription!.id })).paused?.reason, { timeout: 15_000 }).toBe("lapsed");
    const attempts = receiver.at("/plans").length;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(receiver.at("/plans").length).toBe(attempts);
    expect(receiver.at("/plans").slice(1).every((entry) => entry.event.subject === pending)).toBe(true);
  } finally {
    if (subscription) await call(hedy, "workspace.subscription.delete", { id: subscription.id });
    await remove(ada, ...made.reverse());
    await receiver.stop();
    await programs?.close();
    await closeAccounts(accounts);
  }
});

test.describe("on a workspace of one's own", () => {
  test.beforeEach(startEmpty);

  test("a receiver that was away is tried again with the same ids, and reads what it missed from its cursor once each (AGT-04)", async ({ request }) => {
    test.setTimeout(90_000);
    const receiver = await startReceiver();
    let subscription: Subscription | undefined;
    try {
      subscription = await run<Subscription>(request, "workspace.subscription.create", { address: receiver.url("/hooks"), types: ["files.file.created"] });
      const before = await run<{ id: string }>(request, "drive.folder.create", { name: "Before" });
      await expect.poll(() => receiver.deliveries.length, { timeout: 15_000 }).toBe(1);
      const last = receiver.deliveries[0].event.id;
      expect(receiver.deliveries[0].event.subject).toBe(before.id);

      // Away: every attempt is answered "later".
      receiver.answer(() => ({ status: 503, headers: { "retry-after": "1" } }));
      const missed = [await run<{ id: string }>(request, "drive.folder.create", { name: "Missed one" }), await run<{ id: string }>(request, "drive.folder.create", { name: "Missed two" })];
      const tries = () => Math.min(...missed.map((folder) => receiver.deliveries.filter((entry) => entry.event.subject === folder.id).length));
      await expect.poll(tries, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      // Back: the deliveries go through, each with the id of its first attempt.
      receiver.answer(() => ({ status: 204 }));
      await expect.poll(async () => (await run<{ outcome: string }[]>(request, "workspace.delivery.list", { subscription: subscription!.id, limit: 50 }))
        .filter((entry) => entry.outcome === "delivered").length, { timeout: 20_000 }).toBe(3);
      for (const folder of missed) {
        const attempts = receiver.deliveries.filter((entry) => entry.event.subject === folder.id);
        expect(new Set(attempts.map((entry) => entry.headers["webhook-id"])).size).toBe(1);
        expect(attempts.every((entry) => verifies(subscription!.secret, entry))).toBe(true);
      }

      // From the last event it had before it went away, the cursor gives each missed one once, over HTTP and over MCP.
      const page = await run<Page>(request, "workspace.event.list", { subscription: subscription.id, after: last });
      expect(page.events.map((event) => event.subject)).toEqual(missed.map((folder) => folder.id));
      const viaMcp = await tool(request, "workspace_event_list", { subscription: subscription.id, after: last }) as Page;
      expect(viaMcp.events.map((event) => event.id)).toEqual(page.events.map((event) => event.id));
      expect((await run<Page>(request, "workspace.event.list", { subscription: subscription.id, after: page.cursor })).events).toEqual([]);
    } finally {
      if (subscription) await run(request, "workspace.subscription.delete", { id: subscription.id });
      await receiver.stop();
    }
  });

  test("a task asked for with a callback over HTTP or MCP tells that address once when it ends, signed; one cancelled says so (AGT-06)", async ({ request }) => {
    test.setTimeout(90_000);
    const receiver = await startReceiver();
    let subscription: Subscription | undefined;
    try {
      subscription = await run<Subscription>(request, "workspace.subscription.create", { address: receiver.url("/hooks"), types: ["files.file.saved"] });
      // Over HTTP: a test delivery, which runs as a task, asked for with a callback.
      const asked = await run<Task>(request, "workspace.subscription.test", { id: subscription.id, callback: receiver.url("/done") });
      expect(asked.callback?.secret).toMatch(/^whsec_/);
      await expect.poll(() => receiver.at("/done").length, { timeout: 15_000 }).toBe(1);
      const [done] = receiver.at("/done");
      expect([done.event.type, done.event.subject, done.event.data.capability]).toEqual(["workspace.task.completed", asked.id, "workspace.subscription.test"]);
      expect(verifies(asked.callback!.secret!, done)).toBe(true);
      expect(verifies(subscription.secret, receiver.at("/hooks")[0])).toBe(true);
      expect((await run<{ state: string; output: { delivered: boolean } }>(request, "workspace.task.get", { id: asked.id })).output.delivered).toBe(true);

      // Over MCP the same, while the receiver holds the test deliveries; a third test waits its turn and is cancelled.
      receiver.hold((path) => path === "/hooks");
      const viaMcp = await tool(request, "workspace_subscription_test", { id: subscription.id, callback: receiver.url("/done-mcp") }) as Task;
      expect(viaMcp.callback?.secret).toMatch(/^whsec_/);
      const second = await run<Task>(request, "workspace.subscription.test", { id: subscription.id });
      const state = async (id: string) => (await run<Task>(request, "workspace.task.get", { id })).state;
      await expect.poll(async () => [await state(viaMcp.id), await state(second.id)], { timeout: 15_000 }).toEqual(["running", "running"]);
      const third = await run<Task>(request, "workspace.subscription.test", { id: subscription.id, callback: receiver.url("/done-cancelled") });
      expect((await run<Task>(request, "workspace.task.cancel", { id: third.id })).state).toBe("cancelled");
      await expect.poll(() => receiver.at("/done-cancelled").length, { timeout: 15_000 }).toBe(1);
      expect(receiver.at("/done-cancelled")[0].event.type).toBe("workspace.task.cancelled");
      expect(verifies(third.callback!.secret!, receiver.at("/done-cancelled")[0])).toBe(true);
      receiver.release();
      await expect.poll(() => receiver.at("/done-mcp").length, { timeout: 15_000 }).toBe(1);
      expect(verifies(viaMcp.callback!.secret!, receiver.at("/done-mcp")[0])).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(receiver.deliveries.filter((entry) => entry.path.startsWith("/done")).length).toBe(3);
    } finally {
      if (subscription) await run(request, "workspace.subscription.delete", { id: subscription.id });
      await receiver.stop();
    }
  });
});
