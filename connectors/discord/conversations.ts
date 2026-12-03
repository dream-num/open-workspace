import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import { contentLimit, permissions } from "./api.ts";
import { discordPrivateRevision, guildsOf } from "./receive.ts";
import { get, json, quiet, refusal, request, within } from "./requests.ts";

const snowflake = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

/** A company guild text or announcement channel can supply the linked person's own Gateway mentions. */
export const discordConversations: ChatConversations = {
  name: "Discord",
  can: { mentions: true, post: true, threadReply: true, edit: true, ordinaryMessages: false, files: false, directMessages: false },
  fits: text => text.length <= contentLimit,
  privateSpeaker: {
    get: user => get("/users/" + encodeURIComponent(user)),
    read(response, user) {
      if (response.status !== 200) return refusal(response);
      const person = json(response);
      if (!person || person.id !== user || person.bot === true) return { failed: "not_in_conversation" };
      const name = typeof person.global_name === "string" && person.global_name || person.username;
      return typeof name === "string" && name.trim() ? { name: name.trim() } : { failed: "unknown" };
    },
  },
  pairedText: {
    shorten(text, source) {
      const link = "\n<" + source + ">";
      return link.length < contentLimit ? within(text, contentLimit - link.length) + link : undefined;
    },
    acceptsMessage: snowflake,
    // Discord enforces an author's nonce for the past few minutes. The worker leaves a further 30-second margin.
    deduplicationMs: 90_000,
    post(channel, text, marker, thread) {
      return request("POST", "/channels/" + channel + "/messages", { content: text, allowed_mentions: quiet, nonce: marker.replaceAll("-", "").slice(0, 24),
        enforce_nonce: true, ...(thread && { message_reference: { channel_id: channel, message_id: thread, fail_if_not_exists: true } }) });
    },
    revise: (channel, id, text) => request(text === undefined ? "DELETE" : "PATCH", "/channels/" + channel + "/messages/" + id,
      text === undefined ? undefined : { content: text, allowed_mentions: quiet }),
    revised(response, channel, id, removed) {
      if (removed && (response.status === 204 || response.status === 404 && json(response)?.code === 10008)) return { sent: true };
      if (response.status !== 200) return refusal(response);
      const copy = json(response);
      return { sent: !removed && copy?.id === id && copy.channel_id === channel };
    },
    current: {
      get: (id, channel) => get("/channels/" + channel + "/messages/" + id),
      read(response, original) {
        if (response.status !== 200) return refusal(response);
        return discordPrivateRevision(json(response), original);
      },
    },
  },
  accepts: snowflake,
  link(address) {
    const url = URL.parse(address.trim());
    if (!url || url.origin !== "https://discord.com" || url.username || url.password || url.search || url.hash) return;
    const match = /^\/channels\/(\d{1,20})\/(\d{1,20})\/?$/.exec(url.pathname);
    if (match) return { workspace: match[1], conversation: match[2] };
  },
  describe: channel => get("/channels/" + encodeURIComponent(channel)),
  described(response, requested) {
    if (response.status >= 500) return { failed: "unavailable" };
    if (response.status !== 200) return refusal(response);
    const channel = json(response);
    if (!channel || !snowflake(channel.id) || channel.id !== requested || !snowflake(channel.guild_id) ||
        (channel.type !== 0 && channel.type !== 5) || typeof channel.name !== "string" || !channel.name.trim()) return { failed: "not_in_conversation" };
    const privateChannel = Array.isArray(channel.permission_overwrites) && channel.permission_overwrites.some(entry => entry?.type === 0 &&
      entry.id === channel.guild_id && typeof entry.deny === "string" && /^\d{1,32}$/.test(entry.deny) && (BigInt(entry.deny) & permissions.VIEW_CHANNEL) !== 0n &&
      typeof entry.allow === "string" && /^\d{1,32}$/.test(entry.allow) && (BigInt(entry.allow) & permissions.VIEW_CHANNEL) === 0n);
    return { name: "#" + channel.name, workspace: channel.guild_id, ...(privateChannel && { privateChannel: channel.id }) };
  },
  mentionAccess: {
    workspaceSetting: "guildIds",
    includes: (setting, guild) => guildsOf({ guildIds: setting }).includes(guild),
    member: (channel, user) => get("/channels/" + encodeURIComponent(channel) + "/permissions/member/" + encodeURIComponent(user)),
    checked(response) {
      if (response.status >= 500) return { failed: "unavailable" };
      if (response.status !== 200) return refusal(response);
      const value = json(response)?.permissions;
      return { visible: typeof value === "string" && /^\d{1,32}$/.test(value) && (BigInt(value) & permissions.VIEW_CHANNEL) !== 0n };
    },
  },
};
