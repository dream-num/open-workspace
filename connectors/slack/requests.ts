import type { PlatformAnswer, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent } from "@open-workspace/core/chat-platform";
import type { TaskState } from "@open-workspace/core/task";

function message(target: PlatformReplyTarget, text: string, messageId?: string): PlatformRequest {
  if (target.directMessage) return { kind: "unsupported", feature: "directMessages" };
  const method = messageId === undefined ? "chat.postMessage" : "chat.update";
  const content = {
    channel: target.conversation,
    text: text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }],
    parse: "none", link_names: false,
  };
  const body = messageId === undefined
    ? { ...content, thread_ts: target.thread, unfurl_links: false, unfurl_media: false }
    : { ...content, ts: messageId };
  return { kind: "request", method: "POST", url: `https://slack.com/api/${method}`,
    authorization: "bearer", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export function slackAnswer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
  if (reply.files?.length) return { kind: "unsupported", feature: "files" };
  return message(reply, reply.text, messageId);
}

export function slackState(target: PlatformReplyTarget, state: TaskState, messageId?: string): PlatformRequest {
  return message(target, state, messageId);
}

const refusals: Record<string, Extract<PlatformSent, { failed: string }>["failed"]> = {
  ratelimited: "rate_limited",
  rate_limited: "rate_limited",
  not_in_channel: "not_in_conversation",
  channel_not_found: "not_in_conversation",
  token_revoked: "revoked",
  invalid_auth: "revoked",
  account_inactive: "revoked",
  not_authed: "revoked",
  token_expired: "revoked",
};

export function slackSent({ status, body }: PlatformResponse): PlatformSent {
  if (status === 429) return { failed: "rate_limited" };
  if (!(status >= 200 && status < 300)) return { failed: "unknown" };
  let result: { ok?: unknown; ts?: unknown; error?: unknown } | null;
  try { result = JSON.parse(body); }
  catch { return { failed: "unknown" }; }
  if (result?.ok === true && typeof result.ts === "string" && /^\d+\.\d+$/.test(result.ts)) {
    return { message: result.ts };
  }
  if (result?.ok === false && typeof result.error === "string" && Object.hasOwn(refusals, result.error)) {
    return { failed: refusals[result.error] };
  }
  return { failed: "unknown" };
}
