import { defaultAiBadgeLabel } from "@open-workspace/core/ai-disclosure";
import { slackText } from "@open-workspace/core/chat-platform-targets";
import type { PlatformAnswer, PlatformIdentified, PlatformFailure, PlatformSpeaker, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformState } from "@open-workspace/core/chat-platform";
import { directChannel } from "./receive.ts";

/** Every Web API method is under this origin, and nothing else is sent to. */
export const slackOrigin = "https://slack.com";

function post(method: string, body: object): PlatformRequest {
  return { kind: "request", method: "POST", url: `${slackOrigin}/api/${method}`,
    authorization: "bearer", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export const slackIdentify = () => post("auth.test", {});

function content(target: PlatformReplyTarget, text: string, links: PlatformAnswer["links"] = [], marker?: string, includeFeedbackActions = false) {
  const elements: { type: string; text: string; url?: string }[] = [{ type: "text", text }];
  if (target.actionUrl && text.endsWith(target.actionUrl)) {
    elements[0].text = text.slice(0, -target.actionUrl.length);
    elements.push({ type: "link", url: target.actionUrl, text: "Open Workspace" });
  }
  const aiBadge = target.aiDisclosure ? (target.aiDisclosure.label?.trim() || defaultAiBadgeLabel(target.aiDisclosure.locale)) : undefined;
  const fallback = [aiBadge ? `[${aiBadge}] ${text}` : text];
  for (const link of links) {
    elements.push({ type: "text", text: "\n" }, { type: "link", text: link.text, url: link.url });
    fallback.push(link.text);
  }
  const contextLabel = target.personalAgent
    ? (aiBadge ? `${target.personalAgent.name} · ${aiBadge}` : target.personalAgent.name)
    : (aiBadge ? (target.aiDisclosure?.agentName ? `${target.aiDisclosure.agentName} · ${aiBadge}` : aiBadge) : undefined);
  const feedbackBlock = includeFeedbackActions && target.aiDisclosure
    ? [{
      type: "actions",
      block_id: "ow_feedback",
      elements: [
        { type: "button", action_id: "ow_feedback_good", text: { type: "plain_text", text: "Good" }, value: "good" },
        { type: "button", action_id: "ow_feedback_bad", text: { type: "plain_text", text: "Bad" }, value: "bad" },
      ],
    }]
    : [];
  return {
    channel: target.conversation,
    text: slackText(fallback.join("\n")),
    blocks: [
      ...(contextLabel ? [{ type: "context", elements: [
        ...(target.personalAgent?.image ? [{ type: "image", image_url: target.personalAgent.image, alt_text: target.personalAgent.name }] : []),
        { type: "plain_text", text: contextLabel },
      ] }] : []),
      { type: "rich_text", ...(marker && { block_id: marker }), elements: [{ type: "rich_text_section", elements }] },
      ...feedbackBlock,
    ],
    parse: "none", link_names: false,
  };
}

export function slackPrivate(target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string): PlatformRequest {
  if (speaker.platform !== "slack" || !speaker.user.trim()) return { kind: "unsupported", feature: "privateReplies" };
  if (target.directMessage) return message(target, text);
  // Slack hides ephemeral replies if the parent has no thread yet. Address the speaker in the channel.
  return post("chat.postEphemeral", { ...content(target, text), user: speaker.user });
}

function message(target: PlatformReplyTarget, text: string, messageId?: string, links?: PlatformAnswer["links"], includeFeedbackActions = false): PlatformRequest {
  // Even an incorrectly flagged target must never turn a direct answer into a channel post.
  if (target.directMessage && !directChannel(target.conversation)) return { kind: "unsupported", feature: "directMessages" };
  const body = content(target, text, links, undefined, includeFeedbackActions);
  return messageId === undefined
    ? post("chat.postMessage", { ...body, ...(!target.directMessage && { thread_ts: target.thread }), unfurl_links: false, unfurl_media: false })
    : post("chat.update", { ...body, ts: messageId });
}

export function slackPairedPost(conversation: string, text: string, marker: string, thread?: string) {
  return post("chat.postMessage", { ...content({ conversation }, text, [], marker), ...(thread && { thread_ts: thread }),
    unfurl_links: false, unfurl_media: false });
}

export function slackPairedRevision(channel: string, ts: string, text?: string): PlatformRequest {
  return text === undefined ? post("chat.delete", { channel, ts }) : post("chat.update", { ...content({ conversation: channel }, text), ts });
}

export function slackAnswer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
  if (reply.files?.length) return { kind: "unsupported", feature: "files" };
  if (reply.links?.some(link => URL.parse(link.url)?.protocol !== "https:")) return { kind: "unsupported", feature: "links" };
  return message(reply, reply.text, messageId, reply.links, true);
}

export function slackState(target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest {
  return message(target, shown.text, messageId);
}

const refusals: Record<string, Extract<PlatformSent, { failed: string }>["failed"]> = {
  ratelimited: "rate_limited",
  rate_limited: "rate_limited",
  user_not_in_channel: "not_in_conversation",
  not_in_channel: "not_in_conversation",
  channel_not_found: "not_in_conversation",
  token_revoked: "revoked",
  invalid_auth: "revoked",
  account_inactive: "revoked",
  not_authed: "revoked",
  token_expired: "revoked",
  // An installation made before the manifest asked for a scope (channels:read, groups:read): it is updated and reinstalled.
  missing_scope: "missing_permission",
};

export function responseData({ status, body }: PlatformResponse): { data: Record<string, unknown> } | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  if (!(status >= 200 && status < 300)) return { failed: "unknown" };
  let result: Record<string, unknown> | null;
  try { result = JSON.parse(body); }
  catch { return { failed: "unknown" }; }
  if (result?.ok === true) return { data: result };
  if (result?.ok === false && typeof result.error === "string" && Object.hasOwn(refusals, result.error)) {
    return { failed: refusals[result.error] };
  }
  return { failed: "unknown" };
}

export function slackIdentified(response: PlatformResponse): PlatformIdentified {
  const result = responseData(response);
  if ("failed" in result) return result;
  const { user_id, bot_id, team_id } = result.data;
  if (typeof bot_id !== "string" || !bot_id.trim() || typeof user_id !== "string" || !user_id.trim()) return { failed: "unknown" };
  return { botUserId: user_id, ...(typeof team_id === "string" && { installation: team_id }) };
}

export function slackSent(response: PlatformResponse): PlatformSent {
  const result = responseData(response);
  if ("failed" in result) return result;
  const timestamp = result.data.ts ?? result.data.message_ts;
  return typeof timestamp === "string" && /^\d+\.\d+$/.test(timestamp) ? { message: timestamp } : { failed: "unknown" };
}
