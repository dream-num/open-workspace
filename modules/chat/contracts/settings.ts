/*
 * Setting keys for Chat policies and forwarding managed by Admin › Apps › Chat panels.
 * Kept in a standalone leaf file so the admin entry bundle imports only these string constants.
 */
export const chatPolicySettingKeys = {
  historyDefault: "chat.historyDefault",
  historyDefaultLocked: "chat.historyDefaultLocked",
  messageExpiryDays: "chat.messageExpiryDays",
  autoAcceptInvitations: "chat.autoAcceptInvitations",
  externalMessaging: "chat.externalMessaging",
  externalSpaces: "chat.externalSpaces",
  fileSharing: "chat.fileSharing",
  externalFileSharing: "chat.externalFileSharing",
  thirdPartyApps: "chat.thirdPartyApps",
  thirdPartyAppsAllowlist: "chat.thirdPartyApps.allowlist",
  messageTakeBack: "chat.messageTakeBack",
  recallWindowMinutes: "chat.recallWindowMinutes",
  recallReedit: "chat.recallReedit",
  recallReeditMinutes: "chat.recallReeditMinutes",
  linkCardsWorkspace: "chat.linkCards.workspace",
  outsideLinkPreviews: "chat.linkPreviews.outside",
  outsideLinkPreviewsWithGuests: "chat.linkPreviews.withGuests",
  linkPreviewBlockedDomains: "chat.linkPreviews.blockedDomains",
  linkPreviewAllowedDomains: "chat.linkPreviews.allowedDomains",
  linkPreviewCacheMinutes: "chat.linkPreviews.cacheMinutes",
} as const;

export const chatPersonalSettingKeys = {
  outsideLinkPreviews: "chat.linkPreviews.personal",
} as const;

export const chatAdminManagedSettings: readonly string[] = [
  ...Object.values(chatPolicySettingKeys),
  "chat.forward.copyTargets",
  "chat.forward.maxCopyBytes",
  "chat.forward.outsideScope",
  "chat.forward.allowedDepartments",
  "chat.forward.roomsWithGuests",
  "chat.forward.allowedDestinations",
];
