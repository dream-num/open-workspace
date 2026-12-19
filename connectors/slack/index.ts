import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { slackManifest } from "./manifest.ts";
import { readSlack, readSlackPrivateMessage, slackDeliveryId } from "./receive.ts";
import { slackAnswer, slackIdentify, slackIdentified, slackOrigin, slackPrivate, slackSent, slackState } from "./requests.ts";
import { validSlackSignature } from "./signature.ts";

export { buildSlackStanceBlocks, parseSlackStanceAction, slackStanceProposalRequest } from "./stances.ts";

export const slackSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** Slack issues both when the app is installed. The bot token is itself the bearer of every request. */
export const slackCredentials = [{ id: "signingSecret", secret: true }, { id: "botToken", secret: true }] as const;

export function slackConnector(botUserId?: string, socketMode = false): ChatPlatformConnector {
  return {
    platform: "slack",
    supports: slackSupport,
    credentials: socketMode ? [{ id: "appToken", secret: true }, { id: "botToken", secret: true }] : slackCredentials,
    sendsWith: ["botToken"],
    // Slack authenticates the event through its request signature or the app’s Socket Mode session.
    speakerSigned: true,
    // The identity's sender refuses a request to any other origin before it adds the bot token.
    origins: [slackOrigin],
    verify: validSlackSignature,
    deliveryId: slackDeliveryId,
    read: delivery => readSlack(delivery, botUserId),
    privateMessage: delivery => readSlackPrivateMessage(delivery, botUserId),
    identify: slackIdentify,
    identified: slackIdentified,
    private: slackPrivate,
    answer: slackAnswer,
    state: slackState,
    sent: slackSent,
    manifest: options => slackManifest(options, socketMode),
  };
}
