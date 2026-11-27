import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import type { Headers } from "./testing.ts";

type ConsentApi = { call(method: "POST", url: string, body: object, who: Headers): Promise<{ status: number; body: any }> };

/** Follow the link from the author's task the same way the workspace's consent page does. */
export async function approveMentionConsent(api: ConsentApi, grantUrl: string, who: Headers) {
  const target = new URL(grantUrl, who.origin);
  assert.equal(target.origin, who.origin);
  assert.ok(target.hash.startsWith("#/authorize?"));
  const request = Object.fromEntries(new URLSearchParams(target.hash.slice("#/authorize?".length)));
  const asked = await api.call("POST", routes.oauthRequest, request, who);
  assert.equal(asked.status, 200, asked.body?.message);
  const view: ConsentRequestView = asked.body;
  assert.equal(view.refusal, undefined);
  assert.equal(view.workspace.id, request.resource);
  assert.equal(view.app.id, request.client_id);
  // The link names what it asks by a digest only: what the page shows must be exactly what the task asked for.
  const shown = view.items?.map(item => item.detail);
  assert.ok(shown?.length);
  assert.equal(request.authorization_details, undefined);
  assert.equal(createHash("sha256").update(JSON.stringify(shown)).digest("base64url"), request.nonce);
  const selected = view.items!.map((item, index) => ({ index, duration: item.duration }));
  const given = await api.call("POST", routes.oauthConsent, { ...request, selected, approve: true, account: view.person.id, workspace: view.workspace.id }, who);
  assert.equal(given.status, 200, given.body?.message);
  return given.body.redirect as string;
}
