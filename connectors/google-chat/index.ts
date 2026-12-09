import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { chatApi, tokenOrigin } from "./hosts.ts";
import { googleChatSigningKeys } from "./keys.ts";
import { googleChatManifest } from "./manifest.ts";
import { googleChatDeliveryId, googleChatPlatform, readGoogleChat } from "./receive.ts";
import { googleChatAuthorized, googleChatBot, googleChatIdentified, googleChatMember, googleChatRequests, googleChatSent } from "./requests.ts";
import { googleChatKeyKnown, validGoogleChatDelivery } from "./token.ts";

export { googleChatPlatform } from "./receive.ts";
export { buildGoogleChatStanceCard, parseGoogleChatStanceAction } from "./stances.ts";

/** Google Chat takes files from an app through its media upload, which this connector does not build. */
export const googleChatSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/**
 * What the Google Cloud console and the Admin console show, and the service account's key. The project number is
 * also the installation's id; the customer ID and the domain ID are the Google Workspace account the installation
 * serves, the first as its spaces name it and the second as its people do.
 */
export const googleChatCredentials = [{ id: "projectNumber", secret: false }, { id: "serviceAccountEmail", secret: false },
  { id: "privateKey", secret: true }, { id: "customerId", secret: false }, { id: "domainId", secret: false }] as const;

/** `now` is the clock an assertion is issued by, in Unix milliseconds: the interface hands `authorize` none. */
export function googleChatConnector(_botUserId?: string, now: () => number = Date.now): ChatPlatformConnector {
  return {
    platform: googleChatPlatform,
    supports: googleChatSupport,
    credentials: googleChatCredentials,
    // The service account's address and key are exchanged with Google's token endpoint for the Chat API's bearer.
    sendsWith: ["serviceAccountEmail", "privateKey"],
    // Every token Google Chat sends names the project number as its audience, which the console shows.
    installationFrom: "projectNumber",
    // The token binds the issuer, the project and its time, not the body: a captured one can carry an event naming
    // someone else, so changes wait for the person's own yes, and the speaker must be a member of the space.
    speakerSigned: false,
    origins: [chatApi],
    exchangeOrigin: tokenOrigin,
    signingKeys: googleChatSigningKeys,
    keyKnown: googleChatKeyKnown,
    verify: validGoogleChatDelivery,
    deliveryId: googleChatDeliveryId,
    read: readGoogleChat,
    ...googleChatRequests(now),
    identified: googleChatIdentified,
    member: googleChatMember,
    bot: googleChatBot,
    authorized: googleChatAuthorized,
    sent: googleChatSent,
    manifest: googleChatManifest,
  };
}
