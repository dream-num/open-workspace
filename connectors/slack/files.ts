import { slackText } from "@open-workspace/core/chat-platform-targets";
import type { ConversationFiles } from "@open-workspace/core/chat-platform-targets";
import { responseData, slackOrigin } from "./requests.ts";

const fileId = /^F[A-Z0-9]+$/;

/** Slack stages bytes privately, then shares all selected files together in one channel post. */
export const slackFiles: ConversationFiles = {
  begin(name, size) {
    return { kind: "request", method: "POST", url: `${slackOrigin}/api/files.getUploadURLExternal`, authorization: "bearer",
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ filename: name, length: String(size) }).toString() };
  },
  slot(response) {
    const result = responseData(response);
    if ("failed" in result) return result;
    const { file_id: id, upload_url: address } = result.data;
    const url = typeof address === "string" ? URL.parse(address) : null;
    if (typeof id !== "string" || !fileId.test(id) || !url || url.origin !== "https://files.slack.com" || !url.pathname.startsWith("/upload/v1/")
      || url.username || url.password || url.hash) return { failed: "unknown" };
    return { id, url: url.href };
  },
  complete(conversation, files, text) {
    return { kind: "request", method: "POST", url: `${slackOrigin}/api/files.completeUploadExternal`, authorization: "bearer",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ channel_id: conversation, files,
        initial_comment: slackText(text) }) };
  },
  completed(response) {
    const result = responseData(response);
    return "failed" in result ? result : { sent: true };
  },
};
