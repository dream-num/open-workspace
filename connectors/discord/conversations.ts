import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import { permissions } from "./api.ts";
import { guildsOf } from "./receive.ts";
import { get, json, refusal } from "./requests.ts";

const snowflake = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

/** A company guild text or announcement channel can supply the linked person's own Gateway mentions. */
export const discordConversations: ChatConversations = {
  name: "Discord",
  can: { mentions: true, post: false, threadReply: false, edit: false, ordinaryMessages: false, files: false, directMessages: false },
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
    return { name: "#" + channel.name, workspace: channel.guild_id };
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
