import { chatPlatformEvents, ownMentionCapabilities, type OwnMentionSource } from "@open-workspace/core/chat-platform-installations";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { targetName } from "@open-workspace/core/recipient";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ChatTargets } from "@open-workspace/server-core/chat-targets";
import { currentMentionLink } from "./chat-platform-grants.ts";
import type { ChatTargetServices } from "./chat-targets.ts";

/** A named source is narrower than a place to post: only the speaker's own verified mentions qualify. */
export function mentionSourceCapabilities(chat: ChatTargetServices, targets: ChatTargets): Capability[] {
  async function member(as: ExecutionContext) {
    if (as.actor.kind !== "person") return;
    const role = (await chat.memberships?.roles?.(as.workspace, [as.actor.id]))?.get(as.actor.id);
    if (role && role !== "guest") return { ...as, role };
  }

  function signsMentions(platform: string) {
    const connector = chat.platforms.get(platform);
    return Boolean(connector?.conversations?.can.mentions && connector.connect().speakerSigned);
  }

  async function sources(as: ExecutionContext, targetId?: string) {
    const reader = await member(as);
    if (!reader) return [];
    const links = (await chat.repository.links(as.workspace, as.actor.id)).filter(link => link.revokedAt === undefined);
    if (!links.length) return [];
    const active = new Set<string>();
    for (const row of await chat.repository.installations(as.workspace)) {
      if (!signsMentions(row.platform)) continue;
      for (const link of links.filter(link => link.speaker.platform === row.platform)) {
        if ((await currentMentionLink(chat, row, link.speaker, chat.now()))?.account === as.actor.id) { active.add(row.id); break; }
      }
    }
    const rows = targetId ? [await chat.targets.get(as.workspace, targetId)].filter(row => row !== undefined) : await chat.targets.list(as.workspace);
    const ids = rows.filter(row => row.connection === "app" && row.installation && active.has(row.installation)).map(row => row.id);
    const found: OwnMentionSource[] = [];
    for (const target of await targets.get(reader, ids, { purpose: "flow" })) {
      if (!("can" in target) || !target.can.mentions) continue;
      if (!targetId && (as.delegation || as.actor.agent)) {
        const access = await chat.registry?.check(ownMentionCapabilities.get.id, { target: target.id }, as);
        if (!access || access.refusal) continue;
      }
      found.push({ id: target.id, platform: target.display.platform, name: targetName(target.display) });
    }
    return found;
  }
  const list: Capability = { definition: ownMentionCapabilities.list, run: (_, as) => sources(as) };
  const get: Capability<{ target: string }> = { definition: ownMentionCapabilities.get, async run({ target }, as) {
    const [source] = await sources(as, target);
    if (!source) throw new WorkspaceError("not_found", "This linked app conversation is unavailable.");
    return source;
  } };

  const match: Capability<{ target: string; event: string; contains?: string }> = { definition: ownMentionCapabilities.match, async run(input, as) {
    const denied = { matched: false };
    const reader = await member(as);
    if (!reader) return denied;
    const event = await chat.events.get(input.event);
    if (event?.workspace !== as.workspace || event.type !== chatPlatformEvents.ownMention.type || event.actorid !== as.actor.id || event.subject !== as.actor.id) return denied;
    const receipt = (event.data as { receipt: string }).receipt;
    if (event.causationid !== receipt) return denied;
    const signed = await chat.events.get(receipt);
    if (signed?.workspace !== as.workspace || signed.type !== chatPlatformEvents.mention.type || !signed.subject) return denied;
    const data = signed.data as { account: string; deliveryId: string };
    if (data.account !== as.actor.id) return denied;
    const row = await chat.targets.get(as.workspace, input.target);
    if (row?.connection !== "app" || row.installation !== signed.subject || !row.conversation || !signsMentions(row.platform)) return denied;
    const installation = await chat.repository.installation(as.workspace, signed.subject);
    const claim = await chat.repository.delivery(signed.subject, data.deliveryId);
    const mention = claim?.mention;
    if (!installation || claim?.outcome !== "mention" || claim.state !== "handed" || !mention || mention.deliveryId !== data.deliveryId ||
      mention.directMessage || mention.outside || mention.conversation !== row.conversation || mention.installation !== installation.installation || mention.speaker.platform !== row.platform) return denied;
    const original = await chat.grants?.deliveryItem(installation.id, data.deliveryId);
    const link = await currentMentionLink(chat, installation, mention.speaker, chat.now());
    if (!link || link.account !== as.actor.id || original?.id !== link.item) return denied;
    if (!(await targets.get(reader, [row.id], { purpose: "flow" })).length) return denied;
    return { matched: !input.contains || mention.text.toLowerCase().includes(input.contains.toLowerCase()) };
  } };
  return [list, get as unknown as Capability, match as unknown as Capability];
}
