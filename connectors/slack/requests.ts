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

export function slackSent({ status, body }: PlatformResponse): PlatformSent {
  if (status === 429) return { failed: "rate_limited" };
  let result: { ok?: unknown; ts?: unknown; error?: unknown } | null;
  try { result = JSON.parse(body); }
  catch { return { failed: "unknown" }; }
  if (status >= 200 && status < 300 && result?.ok === true && typeof result.ts === "string" && /^\d+\.\d+$/.test(result.ts)) {
    return { message: result.ts };
  }
  if (result?.ok === false) {
    switch (result.error) {
      case "ratelimited": return { failed: "rate_limited" };
      case "not_in_channel": return { failed: "not_in_conversation" };
      case "token_revoked": return { failed: "revoked" };
    }
  }
  return { failed: "unknown" };
}
