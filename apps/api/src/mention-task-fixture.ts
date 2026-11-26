import assert from "node:assert/strict";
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
  assert.deepEqual(view.items?.map(item => item.detail), JSON.parse(request.authorization_details));
  const selected = view.items!.map((item, index) => ({ index, duration: item.duration }));
  const given = await api.call("POST", routes.oauthConsent, { ...request, selected, approve: true, account: view.person.id, workspace: view.workspace.id }, who);
  assert.equal(given.status, 200, given.body?.message);
  return given.body.redirect as string;
}
