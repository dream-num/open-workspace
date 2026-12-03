import assert from "node:assert/strict";
import { botFrameworkMetadata, keysUrl, mention, published, serviceUrl, signed } from "@open-workspace/connector-teams/testing";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { graphMessage, rsc, teamsGraphFixture } from "./testing-teams-channel.ts";

const answer = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
const bot = "28:" + rsc.app;
const prefix = "/v1.0/teams/" + rsc.team + "/channels/" + rsc.channel + "/messages";
const service = new URL(serviceUrl);
export function teamsWriteFixture() {
  const graph = teamsGraphFixture(), keys = published();
  type Message = Omit<ReturnType<typeof graphMessage>, "from" | "mentions"> & {
    from: { user?: { id: string }; application?: { id: string; applicationIdentityType: string } };
    mentions: { id: number; mentioned: { application?: { id: string; applicationIdentityType: string }; user?: { id: string } } }[];
  };
  const rows = new Map<string, Message>();
  const hooks: { original?: () => Promise<void>; receipt?: (page: number) => Promise<void> } = {};
  const calls: { method: string; id: string; parent?: string; text?: string }[] = [];
  const state = { hideReceipts: false, loseNext: false, throttleNext: false, wrongAuthor: false, beforeReceiptPages: 0, receiptPages: [] as number[] };
  let sequence = 1700000000000;
  const transport: GuardedOutsideTransport = async req => {
    if (req.url === botFrameworkMetadata) return keys[0]!;
    if (req.url === keysUrl) return keys[1]!;
    const url = new URL(req.url), path = decodeURIComponent(url.pathname);
    if (url.origin === service.origin) {
      assert.equal(req.headers.authorization, "Bearer ows-testing-bot-only");
      assert.ok(path.startsWith(service.pathname + "v3/conversations"), path);
      const body = req.body ? JSON.parse(req.body) : {};
      if (state.throttleNext) { state.throttleNext = false; return { ...answer({}, 429), retryAfterMs: 500 }; }
      const where = path.slice((service.pathname + "v3/conversations").length);
      const thread = new RegExp("^/" + rsc.channel.replaceAll(".", "\\.") + ";messageid=(\\d+)/activities/(\\d+)$").exec(where);
      if (req.method === "POST") {
        assert.ok(thread || !where);
        const parent = thread?.[1], id = String(++sequence), activity = parent ? body : body.activity;
        if (parent) { assert.equal(thread![2], parent); assert.equal(activity.replyToId, parent); }
        else { assert.equal(body.channelData?.channel?.id, rsc.channel); assert.equal(body.tenantId, rsc.tenant); assert.equal(body.isGroup, true); }
        assert.equal(activity.textFormat, "plain");
        assert.equal(activity.entities, undefined);
        const message = { ...graphMessage(id, Date.now(), activity.text, parent),
          from: { application: { id: rsc.app, applicationIdentityType: "bot" } }, body: { contentType: "text", content: activity.text } };
        rows.set(id, message); calls.push({ method: "POST", id, parent, text: activity.text });
        if (state.loseNext) { state.loseNext = false; throw new Error("The accepted response was interrupted."); }
        return answer(parent ? { id } : { id: rsc.channel + ";messageid=" + id, activityId: id }, 201);
      }
      assert.ok(thread);
      const row = rows.get(thread[2]!);
      if (!row) return answer({}, 404);
      assert.equal(thread[1], row.replyToId ?? row.id);
      if (req.method === "PUT") { row.body = { contentType: "text", content: body.text }; row.lastEditedDateTime = new Date().toISOString(); }
      else { assert.equal(req.method, "DELETE"); row.deletedDateTime = new Date().toISOString(); }
      calls.push({ method: req.method, id: row.id, ...(row.replyToId && { parent: row.replyToId }), text: body.text });
      return answer(req.method === "PUT" ? { id: row.id } : {}, req.method === "PUT" ? 200 : 202);
    }
    if (url.origin === "https://graph.microsoft.com" && path.startsWith(prefix) && graph.state.readAccess && graph.state.listAccess) {
      assert.equal(req.method, "GET"); assert.equal(req.headers.authorization, "Bearer " + rsc.bearer);
      const suffix = path.slice(prefix.length), collection = /^(?:\/(\d+)\/replies)?$/.exec(suffix);
      if (collection && !url.searchParams.has("$expand")) {
        const parent = collection[1];
        const token = url.searchParams.get("$skiptoken");
        assert.ok(!token || /^receipt-\d+$/.test(token));
        const page = token ? Number(token.slice("receipt-".length)) : 0;
        state.receiptPages.push(page);
        await hooks.receipt?.(page);
        if (page < state.beforeReceiptPages) {
          const next = new URL(req.url); next.searchParams.set("$skiptoken", "receipt-" + (page + 1));
          return answer({ value: [], "@odata.nextLink": next.href });
        }
        const all = [...rows.values()].filter(row => (row.replyToId ?? undefined) === parent);
        const result = state.hideReceipts ? all.flatMap(row => [
          { ...row, id: String(Number(row.id) + 100_000), from: { application: { id: rsc.team, applicationIdentityType: "bot" } } },
          { ...row, id: String(Number(row.id) + 200_000), replyToId: parent ? null : "123" },
          { ...row, id: String(Number(row.id) + 300_000), channelIdentity: { teamId: rsc.team, channelId: "19:other@thread.tacv2" } },
          { ...row, id: String(Number(row.id) + 400_000), from: { user: { id: rsc.speaker } } },
        ]) : all;
        return answer({ value: result });
      }
      if (!collection) {
        const ids = suffix.slice(1).split("/replies/"), row = rows.get(ids.at(-1)!);
        if (row && (row.replyToId ?? undefined) === (ids.length === 2 ? ids[0] : undefined)) {
          if (row.from.user) await hooks.original?.();
          return answer(state.wrongAuthor && row.from.application ?
            { ...row, from: { application: { id: rsc.team, applicationIdentityType: "bot" } } } : row);
        }
      }
    }
    const response = graph.transport(req);
    assert.ok(response, "Only the configured Microsoft endpoints may be reached."); return response;
  };
  function challenge(command: string, now: number, wrong: { team?: string; channel?: string; service?: string; bodyOnly?: boolean } = {}) {
    const id = String(++sequence), channel = wrong.channel ?? rsc.channel;
    const activity = { ...mention, id, timestamp: new Date(now).toISOString(), serviceUrl: wrong.service ?? serviceUrl,
      conversation: { conversationType: "channel", tenantId: rsc.tenant, id: channel + ";messageid=" + id }, from: { ...mention.from, aadObjectId: rsc.speaker },
      recipient: { id: bot, name: "Workspace" }, text: "<at>Workspace</at> " + command,
      entities: [{ type: "mention", text: "<at>Workspace</at>", mentioned: { id: bot, name: "Workspace" } }],
      channelData: { tenant: { id: rsc.tenant }, team: { id: "19:owning-team", aadGroupId: wrong.team ?? rsc.team }, channel: { id: channel } } };
    if (!wrong.bodyOnly) rows.set(id, { ...graphMessage(id, now, '<p><at id="0">Workspace</at> ' + command + "</p>"),
      mentions: [{ id: 0, mentioned: { application: { id: rsc.app, applicationIdentityType: "bot" } } }] });
    return signed(activity, now, { aud: rsc.app, serviceUrl });
  }
  return { ...graph, transport, writes: calls, modes: state, hooks, challenge };
}
