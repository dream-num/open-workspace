import { chatPlatformEvents, ownMentionCapabilities, type OwnMentionSource } from "@open-workspace/core/chat-platform-installations";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import { targetName } from "@open-workspace/core/recipient";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ChatTarget } from "@open-workspace/core/recipient";
import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { StoredInstallation } from "./chat-platform-repository.ts";
import { inAppWorkspace } from "./chat-platform-repository.ts";
import { currentMentionLink } from "./chat-platform-grants.ts";
import type { ChatTargetServices } from "./chat-targets.ts";

/** A named source is narrower than a place to post: only the speaker's own verified mentions qualify. */
export function mentionSourceCapabilities(chat: ChatTargetServices, visibleTargets: (as: ExecutionContext, ids: string[]) => Promise<ChatTarget[]>): Capability[] {
  async function member(as: ExecutionContext) {
    if (as.actor.kind !== "person") return;
    const role = (await chat.memberships?.roles?.(as.workspace, [as.actor.id]))?.get(as.actor.id);
    if (role && role !== "guest") return { ...as, role };
  }

  function signsMentions(platform: string) {
    const connector = chat.platforms.get(platform);
    return Boolean(connector?.conversations?.can.mentions && connector.connect().speakerSigned);
  }

  type SignedSpeaker = { speaker: PlatformSpeaker; item: string };
  async function localSources(as: ExecutionContext, targetId?: string, required?: SignedSpeaker) {
    const reader = await member(as);
    if (!reader) return [];
    const links = (await chat.repository.links(as.workspace, as.actor.id)).filter(link => link.revokedAt === undefined);
    if (!links.length) return [];
    const rows = targetId ? [await chat.targets.get(as.workspace, targetId)].filter(row => row !== undefined) : await chat.targets.list(as.workspace);
    const ids = new Set(rows.flatMap(row => row.connection === "app" && row.installation ? [row.installation] : []));
    if (!ids.size) return [];
    const installations = targetId ? [await chat.repository.installation(as.workspace, [...ids][0])].filter(row => row !== undefined)
      : (await chat.repository.installations(as.workspace)).filter(row => ids.has(row.id));
    const active = new Map<string, { installation: StoredInstallation; speakers: SignedSpeaker[] }>();
    for (const installation of installations) {
      if (!signsMentions(installation.platform)) continue;
      const speakers: SignedSpeaker[] = [];
      for (const { speaker } of links) {
        if (speaker.platform !== installation.platform || (required && (speaker.workspace !== required.speaker.workspace ||
            speaker.platform !== required.speaker.platform || speaker.user !== required.speaker.user))) continue;
        const link = await currentMentionLink(chat, installation, speaker, chat.now());
        if (link?.account === as.actor.id && (!required || link.item === required.item)) speakers.push({ speaker, item: link.item });
      }
      if (speakers.length) active.set(installation.id, { installation, speakers });
    }
    const candidates = new Map(rows.filter(row => row.connection === "app" && row.installation && row.conversation && active.has(row.installation)).map(row => [row.id, row]));
    const found = [];
    for (const target of await visibleTargets(reader, [...candidates.keys()])) {
      if (!target.can.mentions) continue;
      if (as.delegation || as.actor.agent) {
        const access = await chat.registry?.check(ownMentionCapabilities.get.id, { target: target.id }, as);
        if (!access || access.refusal) continue;
      }
      const row = candidates.get(target.id)!;
      found.push({ target, conversation: row.conversation!, ...active.get(row.installation!)! });
    }
    return found;
  }

  async function sources(as: ExecutionContext, targetId?: string, required?: SignedSpeaker): Promise<OwnMentionSource[]> {
    const found: OwnMentionSource[] = [];
    for (const candidate of await localSources(as, targetId, required)) {
      const { target, conversation, installation } = candidate;
      const connector = chat.platforms.get(installation.platform)?.conversations;
      if (!connector) continue;
      if (connector.mentionAccess) {
        async function current(linked?: SignedSpeaker) {
          const [record] = await localSources(as, target.id, linked ?? required);
          return record?.installation.id === installation.id && record.installation.updatedAt === installation.updatedAt && record.conversation === conversation;
        }
        const authorize = (linked?: SignedSpeaker) => async () => {
          if (!await current(linked)) throw new WorkspaceError("forbidden", "The linked channel is unavailable.");
        };
        let admitted = false;
        try {
          const checked = await chat.sender.ask(installation, connector.describe(conversation), response => connector.described(response, conversation), authorize());
          if ("failed" in checked || "kind" in checked || !inAppWorkspace(connector, installation, checked.workspace)) continue;
          for (const linked of candidate.speakers) {
            const permission = await chat.sender.ask(installation, connector.mentionAccess.member(conversation, linked.speaker.user),
              connector.mentionAccess.checked, authorize(linked));
            if (!("failed" in permission || "kind" in permission) && permission.visible && await current(linked)) { admitted = true; break; }
          }
        } catch (error) {
          // A signed occurrence retains its position while Discord is temporarily unavailable.
          if (required && error instanceof RetryLater) {
            throw new WorkspaceError("rate_limited", "The platform asked to check channel access later.", { retryable: true, retryAfter: Math.ceil(error.afterMs / 1000) });
          }
          if (required && isWorkspaceError(error) && ["rate_limited", "unavailable"].includes(error.code)) throw error;
          if (!isWorkspaceError(error) && !(error instanceof RetryLater)) throw error;
        }
        if (!admitted) continue;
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
    if (!original || !(await sources(reader, row.id, { speaker: mention.speaker, item: original.id })).length) return denied;
    return { matched: !input.contains || mention.text.toLowerCase().includes(input.contains.toLowerCase()) };
  } };
  return [list, get as unknown as Capability, match as unknown as Capability];
}
