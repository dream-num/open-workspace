import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { slackManifest } from "./manifest.ts";
import { readSlack, slackDeliveryId } from "./receive.ts";
import { slackAnswer, slackSent, slackState } from "./requests.ts";
import { validSlackSignature } from "./signature.ts";

export const slackSupport = { threads: true, editAnswer: true, states: true, directMessages: false, files: false } as const;

export function slackConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "slack",
    supports: slackSupport,
    verify: validSlackSignature,
    deliveryId: slackDeliveryId,
    read: delivery => readSlack(delivery, botUserId),
    answer: slackAnswer,
    state: slackState,
    sent: slackSent,
    manifest: slackManifest,
  };
}
