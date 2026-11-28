import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routes, type Session } from "@open-workspace/core/api";
import { readConfig } from "@open-workspace/server-core/config";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { compose } from "./server.ts";

for (const database of ["sqlite", "postgres"] as const) {
  test(`CL-11 ${database}: the console link claims the first administrator once and standard sessions survive a restart`, async () => {
    const postgres = database === "postgres" ? await startTestPostgres() : undefined;
    const data = await mkdtemp(join(tmpdir(), "workspace-setup-"));
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port, origin = "http://127.0.0.1:" + port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const config = readConfig({ PORT: String(port), WORKSPACE_DATA: data, WORKSPACE_MODULES: "organization", WORKSPACE_WORKER: "off",
      WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await postgres?.database() });
    let server: Awaited<ReturnType<typeof compose>> | undefined;
    async function start(loginLink: boolean | "source" = false) {
      server = await compose(config, undefined, loginLink === "source" ? undefined : { loginLink });
      await server.app.listen({ host: "127.0.0.1", port });
      const link = (await server.notes()).find(note => note.includes(routes.installationSignIn + "#"));
      return link && new URL(link.slice(link.indexOf("http")));
    }
    const session = async (cookie = "") => (await fetch(origin + routes.session, { headers: { cookie, connection: "close" } })).json() as Promise<Session>;
    const redeem = (token: string, from = origin) => fetch(origin + routes.installationSignIn, {
      method: "POST", headers: { "content-type": "application/json", connection: "close", origin: from }, body: JSON.stringify({ token }),
    });
    try {
      const earlyWorker = await compose({ ...config, worker: "only" });
      await earlyWorker.close();
      const link = await start();
      assert.ok(link);
      const token = link.hash.slice(1);
      assert.equal((await session()).principal, null);
      const worker = await compose({ ...config, worker: "only" }, undefined, { loginLink: false });
      try { assert.ok(!(await worker.notes()).some(note => note.includes(routes.installationSignIn + "#"))); }
      finally { await worker.close(); }
      await server!.close();
      server = undefined;
      assert.equal(await start("source"), undefined);
      assert.equal((await session()).principal, null);
      assert.equal((await fetch(link)).status, 200);
      assert.equal((await redeem(token, "https://other.invalid")).status, 403);
      const attempts = await Promise.all([redeem(token), redeem(token)]);
      assert.deepEqual(attempts.map(result => result.status).sort(), [204, 410]);
      const cookie = attempts.find(result => result.status === 204)?.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie);
      const admin = (await session(cookie)).principal;
      assert.ok(admin?.workspace);
      assert.equal(admin.workspace.role, "owner");
      assert.ok(admin.scopes.includes("admin"));
      assert.equal((await session()).principal, null);
      const second = await server!.app.inject({ method: "POST", url: routes.capability("organization.organization.create"),
        headers: { origin, cookie }, payload: { name: "Studio" } });
      assert.equal(second.json().code, "unsupported", "the console-only deployment still has one organization");
      const metadata = await (await fetch(origin + routes.oauthMetadata)).json() as { token_endpoint: string };
      assert.equal(metadata.token_endpoint, origin + routes.oauthToken);
      const post = async <T>(path: string, body: unknown, headers: Record<string, string> = {}) => {
        const form = body instanceof URLSearchParams;
        const result = await fetch(origin + path, { method: "POST", headers: {
          origin, connection: "close", "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers,
        }, body: form ? body.toString() : JSON.stringify(body) });
        assert.ok(result.ok, await result.clone().text());
        return result.json() as Promise<T>;
      };
      const grant = "urn:ietf:params:oauth:grant-type:device_code";
      const client = await post<{ client_id: string }>(routes.oauthRegister, { client_name: "Installed CLI", grant_types: [grant, "refresh_token"] });
      const device = await post<{ user_code: string; device_code: string }>(routes.oauthDevice, new URLSearchParams({ client_id: client.client_id, scope: "read" }));
      // The page's answer names the account and the organization it showed (AGF-030).
      const asked = await post<{ person: { id: string }; workspace: { id: string } }>(routes.oauthRequest, { userCode: device.user_code }, { cookie });
      await post(routes.oauthConsent, { userCode: device.user_code, approve: true, account: asked.person.id, workspace: asked.workspace.id }, { cookie });
      const delegated = await post<{ access_token: string }>(routes.oauthToken, new URLSearchParams({ grant_type: grant, client_id: client.client_id, device_code: device.device_code }));
      const cli = await post<{ id: string }[]>(routes.capability("workspace.module.list"), {}, { authorization: "Bearer " + delegated.access_token, "x-workspace-client": "cli" });
      assert.ok(cli.some((module) => module.id === "identity"));
      const mcp = await post<{ result: { tools: unknown[] } }>(routes.mcp, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, {
        authorization: "Bearer " + delegated.access_token, accept: "application/json, text/event-stream",
      });
      assert.ok(mcp.result.tools.length > 0);
      await server!.close();
      server = undefined;
      assert.equal(await start(), undefined);
      assert.equal((await session(cookie)).principal?.user.id, admin.user.id);
      assert.equal((await redeem(token)).status, 410);
      await server!.close();
      server = undefined;
      assert.equal(await start("source"), undefined);
      assert.equal((await session()).principal, null);
      assert.equal((await session(cookie)).principal?.user.id, admin.user.id);
      await server!.close();
      server = undefined;
      await assert.rejects(nameFirstAdministrator({ ...config, auth: "oidc" }, "another@example.invalid"), /already/u);
      const login = await start(true);
      assert.ok(login);
      assert.equal((await redeem(login.hash.slice(1))).status, 204);
      assert.equal((await redeem(login.hash.slice(1))).status, 410);
    } finally {
      await server?.close();
      await postgres?.stop();
      removeTestDirectory(data);
    }
  });
}
