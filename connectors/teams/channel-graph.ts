import type { PlatformFailure, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import { graphOrigin } from "./hosts.ts";
import { parsed } from "./json.ts";

export const guid = (value: unknown): value is string => typeof value === "string" &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const channelId = (value: string) => /^19:[\w.+:~-]+@thread\.(?:tacv2|skype)$/.test(value);
export const messageId = (value: unknown): value is string => typeof value === "string" && /^\d{1,24}$/.test(value);

export function graphChannel(conversation: string) {
  const [tenant, team, channel, ...extra] = conversation.split("/");
  if (extra.length || !guid(tenant) || !guid(team) || !channel || !channelId(channel)) return;
  return { tenant, team, channel, url: `${graphOrigin}/v1.0/teams/${team}/channels/${encodeURIComponent(channel)}` };
}

export function channelLink(link: string) {
  const url = URL.parse(link);
  if (!url || url.origin !== "https://teams.microsoft.com" || url.username || url.password) return;
  const path = /^\/l\/channel\/([^/]+)(?:\/[^/]*)?\/?$/.exec(url.pathname);
  const tenant = url.searchParams.getAll("tenantId"), team = url.searchParams.getAll("groupId");
  if (!path || tenant.length !== 1 || team.length !== 1 || !guid(tenant[0]) || !guid(team[0])) return;
  let channel: string;
  try { channel = decodeURIComponent(path[1]!); } catch { return; }
  if (!channelId(channel)) return;
  const workspace = tenant[0].toLowerCase();
  return { workspace, conversation: [workspace, team[0].toLowerCase(), channel].join("/") };
}

export const unsupported: PlatformRequest = { kind: "unsupported", feature: "threads" };
export const graphGet = (url: string): PlatformRequest => ({
  kind: "request", url, method: "GET", authorization: "bearer", headers: { accept: "application/json" }, body: "",
});

export function graphFailure({ status }: PlatformResponse): PlatformFailure | undefined {
  if (status >= 200 && status < 300) return;
  if (status === 401) return { failed: "revoked" };
  if (status === 403) return { failed: "missing_permission" };
  if (status === 404) return { failed: "not_in_conversation" };
  if (status === 429) return { failed: "rate_limited" };
  return { failed: status >= 500 ? "unavailable" : "unknown" };
}

export const graphBody = (response: PlatformResponse) => parsed(response.body);

/** Only forward a continuation to the exact GET collection that issued it. Graph owns the opaque token. */
export function continuation(link: unknown, collection: string): string | undefined {
  if (typeof link !== "string" || link.length > 8_192) return;
  const url = URL.parse(link), expected = URL.parse(collection);
  if (!url || !expected || url.origin !== graphOrigin || url.username || url.password || url.hash) return;
  try { if (decodeURIComponent(url.pathname) !== decodeURIComponent(expected.pathname)) return; } catch { return; }
  const token = url.searchParams.getAll("$skiptoken");
  return token.length === 1 && token[0] && token[0].length <= 4096 ? token[0] : undefined;
}

export function collectionGet(path: string, params: Record<string, string>, token?: string) {
  const query = new URLSearchParams(params);
  if (token) query.set("$skiptoken", token);
  return graphGet(path + "?" + query);
}
