import type { Delegation } from "./api.ts";
import type { PlatformMention } from "./chat-platform.ts";
import { authorizationDetailsSchema, type AuthorizationDetail } from "./grant.ts";

/** The OAuth client registered for this installation, and its requests beyond answering a verified mention. */
export interface PlatformInstallationGrant {
  client: string;
  additionalDetails: AuthorizationDetail[];
}

export const platformMentionReply = { act: "reply", resource: "identity.app" } as const;
export interface PlatformMentionReplyDetail extends AuthorizationDetail {
  actions: [typeof platformMentionReply.act];
  /** The id is the installation's OAuth client. A reply never requests every app. */
  resource: { kind: typeof platformMentionReply.resource; id: string };
}

/** Resolved for one installation in the linked account's organization. */
export interface PlatformLinkGrant {
  account: string;
  delegation: Delegation;
}

export interface DelegatedPlatformMention extends PlatformLinkGrant, Pick<PlatformMention, "installation" | "speaker" | "conversation" | "deliveryId"> {}

const id = { type: "string", minLength: 1 };
export const platformInstallationGrantSchema = {
  type: "object", additionalProperties: false, required: ["client", "additionalDetails"],
  properties: { client: id, additionalDetails: { ...authorizationDetailsSchema, minItems: 0 } },
};
export const platformDelegationSchema = {
  type: "object", additionalProperties: false, required: ["client", "name", "grant"], properties: { client: id, name: id, grant: id },
};
