import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";

/** Synthetic Entra and Graph data for the API and browser fixtures. Every supported request stays inside the process. */
export const rsc = {
  app: "00000000-0000-4000-8000-000000000111", tenant: "00000000-0000-4000-8000-000000000222",
  team: "00000000-0000-4000-8000-000000000333", speaker: "00000000-0000-4000-8000-000000000444",
  channel: "19:private-rsc-board@thread.tacv2", secret: "ows-testing-private-channel-only", bearer: "ows-testing-graph-read-only",
};
export const rscLink = `https://teams.microsoft.com/l/channel/${encodeURIComponent(rsc.channel)}/Board?groupId=${rsc.team}&tenantId=${rsc.tenant}`;
const origin = "https://graph.microsoft.com";
const resource = `/v1.0/teams/${rsc.team}/channels/${rsc.channel}`;
const answer = (body: unknown, status = 200) => ({ body: JSON.stringify(body), status });
export function graphMessage(id: string, created: number, content: string, parent?: string) {
  return { id, messageType: "message", mentions: [] as { id: number; mentioned: { user: { id: string } } }[], channelIdentity: { teamId: rsc.team, channelId: rsc.channel },
    replyToId: parent ?? null, createdDateTime: new Date(created).toISOString(), lastModifiedDateTime: new Date(created).toISOString(),
    lastEditedDateTime: null as string | null, deletedDateTime: null as string | null,
    from: { user: { id: rsc.speaker, userIdentityType: "aadUser" } }, body: { contentType: "html", content } };
}
export function teamsGraphFixture() {
  const messages = new Map<string, ReturnType<typeof graphMessage>>();
  const state = { channel: "private", guest: false, lastMember: true, listAccess: true, readAccess: true, throttleNext: false, graphReads: 0, messageLists: 0, writes: 0 };
  const transport = (req: Parameters<GuardedOutsideTransport>[0]) => {
    const url = new URL(req.url);
    if (url.origin === "https://login.microsoftonline.com" && url.pathname === `/${rsc.tenant}/oauth2/v2.0/token` && req.method === "POST") {
      const form = new URLSearchParams(req.body);
      if (form.get("client_id") !== rsc.app || form.get("client_secret") !== rsc.secret) return answer({}, 401);
      const scope = form.get("scope");
      if (scope !== origin + "/.default" && scope !== "https://api.botframework.com/.default") return answer({}, 403);
      return answer({ access_token: scope === origin + "/.default" ? rsc.bearer : "ows-testing-bot-only", expires_in: 3600 });
    }
    if (req.headers.authorization !== "Bearer " + rsc.bearer) return;
    if (url.origin !== origin || req.method !== "GET") { state.writes++; return answer({}, 403); }
    state.graphReads++;
    const path = decodeURIComponent(url.pathname);
    if (path === resource) return answer({ id: rsc.channel, tenantId: rsc.tenant, membershipType: state.channel, displayName: "RSC review board" });
    if (path === resource + "/members") {
      const member = { "@odata.type": "#microsoft.graph.aadUserConversationMember", roles: [], tenantId: rsc.tenant, userId: rsc.speaker, displayName: "Morgan Chen" };
      if (url.searchParams.get("$skiptoken") === "last") return answer({ value: state.guest ? [{ ...member, roles: ["guest"], tenantId: rsc.team }] : [] });
      return answer({ value: state.lastMember ? [member] : [], "@odata.nextLink": origin + resource + "/members?$skiptoken=last" });
    }
    if (!state.readAccess) return answer({}, 403);
    if (path === resource + "/messages") {
      state.messageLists++;
      if (state.throttleNext) { state.throttleNext = false; return { ...answer({}, 429), retryAfterMs: 60_000 }; }
      if (!state.listAccess) return answer({}, 403);
      const all = [...messages.values()];
      return answer({ value: all.filter(msg => !msg.replyToId).map(msg => ({ ...msg, replies: all.filter(reply => reply.replyToId === msg.id) })) });
    }
    if (path.startsWith(resource + "/messages/")) {
      const ids = path.slice((resource + "/messages/").length).split("/replies/"), msg = messages.get(ids.at(-1)!);
      if (msg && msg.replyToId === (ids.length === 2 ? ids[0] : null)) return answer(msg);
    }
    return answer({}, 404);
  };
  return { state, messages, transport };
}
