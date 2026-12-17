import type { GroupMailIdentity, HeldSend, MailPolicyQuery, MailPolicyUpdate, MailPolicyView } from "@open-workspace/mail-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { AnchorResolutionResult } from "@open-workspace/core/anchors";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import type {
  DeliverabilityRecordsAnswer, DeliverabilityReport, DeliverabilityTestSendOutcome,
  DeliveryRecord, MailAccessPolicy, MailAccount, MailAiAskResult, MailAiCrmContextResult, MailAiDraftAction, MailAiDraftResult, MailAiReplyMode, MailAiReplyResult, MailAiSuggestTimesResult, MailAiSummaryResult, MailAiTone, MailAlias, MailAppPassword, MailAppPasswordCreated, MailAttachment, MailBlockedAction, MailBlockedSender, MailBulkRecipient, MailBulkSendOutcome, MailCardCheck, MailConnectKind, MailCorrection, MailDelivery, MailDraft, MailExternalPolicy, MailExternalSyncResult, MailFolder, MailFolderList, MailGatewayConfig, MailImportJobView, MailImportPersonalListResult, MailImportProviderPreset, MailLabel, MailMessage, MailMove, MailOrgRule, MailOrgRuleAction, MailOrgRuleConditions, MailPreview, MailRuleDirection, MailSecurity, MailSecurityPolicy, MailServerAddress, MailSharedCandidate,
  MailUndoPreference, MailUndoSeconds, MailStatus, MailSummary, Mailbox, SendOutcome, SharedMailbox,
} from "@open-workspace/mail-contracts";
import type { SenderSignature, SignatureUpdate } from "@open-workspace/mail-contracts/signature";
import type { VacationReply, VacationUpdate } from "@open-workspace/mail-contracts/vacation";
import type { SearchQuery } from "./search";

/*
 * What Web Mail asks the server: Mail's capabilities, the same programs call (E2). The page never talks to the mail
 * server; every call is checked there against the person and the mailbox (MAIL-004).
 */

export interface MailPageAnswer { mailbox: string; messages: MailSummary[]; total: number; position: number }
export interface ThreadAnswer { mailbox: string; id: string; subject: string; messages: MailMessage[] }
export interface Outgoing {
  mailbox: string; send: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; html?: string; attachments: { name: string; type: string; content: string }[];
  /** E4: messages of the mailbox attached whole, as .eml files. */
  messages?: string[];
  /** E2: the draft kept at the provider it was written in, which goes once it is sent, and which of its files to send. */
  draft?: string;
  keep?: string[];
}
/** E2: what a draft holds as it is saved; files without content are the draft's own, kept by blobId. */
export interface DraftSave {
  groupFrom?: string;
  mailbox: string; draft?: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; html?: string;
  attachments: { name: string; type: string; content: string }[]; keep: string[]; reply?: string; messages?: string[];
}
/** E4: what became of each recipient of a sent message, or why nothing is known. */
export interface DeliveryAnswer { mailbox: string; available: boolean; reason?: string; recipients: DeliveryRecord[] }
export type RemoteImage = { index: number; type: string; content: string } | { index: number; problem: string };

export const PAGE_SIZE = 50;

export const mailApi = {
  externalRules: (input: MailPolicyQuery) => callCapability<MailPolicyView>("mail.external.get", { ...input }),
  updateExternalRules: (input: MailPolicyUpdate) => callCapability<MailPolicyView>("mail.external.set", { ...input }),
  identities: () => callCapability<{ identities: GroupMailIdentity[] }>("mail.group.identities", {}),
  signature: (mailbox: string) => callCapability<SenderSignature>("mail.signature.get", { mailbox }),
  saveSignature: (input: SignatureUpdate) => callCapability<SenderSignature>("mail.signature.update", input),
  vacation: (mailbox: string) => callCapability<VacationReply>("mail.vacation.get", { mailbox }),
  saveVacation: (input: VacationUpdate) => callCapability<VacationReply>("mail.vacation.update", input),
  status: () => callCapability<MailStatus>("mail.status.get"),
  mailboxes: async () => (await callCapability<{ mailboxes: Mailbox[] }>("mail.mailbox.list")).mailboxes,
  search: (mailbox: string, query: SearchQuery & { folder?: MailFolder; label?: string }, position = 0) =>
    callCapability<MailPageAnswer>("mail.message.search", { mailbox, ...query, limit: PAGE_SIZE, position }),
  thread: (mailbox: string, message: string) => callCapability<ThreadAnswer>("mail.thread.get", { mailbox, message }),
  resolveAnchor: (input: { mailbox: string; message: string; mimePart: string; startOffset: number; quote?: PassageAnchorQuote; revision?: string }) =>
    callCapability<AnchorResolutionResult>("mail.anchor.resolve", input),
  star: (mailbox: string, message: string, starred: boolean) => callCapability("mail.message.star", { mailbox, message, starred }),
  mark: (mailbox: string, messages: string[], seen: boolean) => callCapability("mail.message.mark", { mailbox, messages, seen }),
  attachment: (mailbox: string, message: string, attachment: MailAttachment) =>
    callCapability<MailAttachment & { content: string }>("mail.attachment.get", { mailbox, message, attachment: attachment.blobId }),
  send: (message: Outgoing) => callCapability<HeldSend>("mail.message.send", { ...message, undo: true }),
  reply: (message: Outgoing & { message: string; all?: boolean }) => callCapability<HeldSend>("mail.message.reply", { ...message, undo: true }),
  forward: (message: Outgoing & { message: string }) => callCapability<HeldSend>("mail.message.forward", { ...message, undo: true }),
  shared: async () => (await callCapability<{ shared: SharedMailbox[] }>("mail.shared.list")).shared,
  // E3: the mailboxes a person connects themselves; the page never sees a credential after it is given.
  accounts: async () => (await callCapability<{ accounts: MailAccount[] }>("mail.account.list")).accounts,
  connect: (provider: "gmail" | "microsoft", loginHint?: string) =>
    callCapability<{ authorizationUrl: string }>("mail.account.connect", { provider, ...(loginHint ? { loginHint } : {}) }),
  addImap: (input: { address: string; name?: string; user?: string; password: string; imap: MailServerAddress; smtp: MailServerAddress }) =>
    callCapability<{ account: MailAccount }>("mail.account.imap.add", input),
  addShared: (mailbox: string, address: string) => callCapability<{ account: MailAccount }>("mail.account.shared.add", { mailbox, address }),
  findShared: (mailbox: string) => callCapability<{ mailboxes: MailSharedCandidate[] }>("mail.account.shared.find", { mailbox }),
  connectImap: (input: { address: string; name?: string; user?: string; imap: MailServerAddress; smtp: MailServerAddress }) =>
    callCapability<{ authorizationUrl: string }>("mail.account.imap.connect", input),
  removeAccount: (address: string) => callCapability("mail.account.remove", { address }),
  // E4: messages as files, cleaned HTML's pictures, delivery, and the cards of the workspace's files.
  original: (mailbox: string, message: string) => callCapability<{ name: string; type: string; content: string }>("mail.message.original.get", { mailbox, message }),
  preview: (mailbox: string, message: string, attachment: string) => callCapability<MailPreview>("mail.attachment.preview", { mailbox, message, attachment }),
  part: (mailbox: string, message: string, attachment: string, part: string) =>
    callCapability<{ name: string; type: string; content: string }>("mail.attachment.get", { mailbox, message, attachment, part }),
  remote: async (mailbox: string, message: string, attachment?: string) =>
    (await callCapability<{ images: RemoteImage[] }>("mail.remote.get", { mailbox, message, ...(attachment ? { attachment } : {}) })).images,
  delivery: (mailbox: string, message: string) => callCapability<DeliveryAnswer>("mail.delivery.get", { mailbox, message }),
  cardCheck: (mailbox: string, file: string, recipients: string[]) => callCapability<MailCardCheck>("mail.card.check", { mailbox, file, recipients }),
  /** OD3: the sender's Mail/<mailbox> folder, where the picker's Upload puts files before they go in as cards. */
  uploadFolder: (mailbox: string) => callCapability<{ mailbox: string; folder: string }>("mail.upload.prepare", { mailbox }),
  // E2: drafts kept at the provider, folders and labels with their counts, archive and the Trash, new mail.
  proofreadDraft: (mailbox: string, body: string) => callCapability<{ text: string; notices: string[]; changes: MailCorrection[] }>("mail.draft.proofread", { mailbox, body }),
  suggestDraft: (mailbox: string, prompt: string) => callCapability<{ text: string; notices: string[] }>("mail.draft.suggest", { mailbox, prompt }),
  saveDraft: (input: DraftSave) => callCapability<{ draft: MailDraft }>("mail.draft.save", input),
  draft: (mailbox: string, draft: string) => callCapability<{ draft: MailDraft }>("mail.draft.get", { mailbox, draft }),
  sendDraft: (mailbox: string, draft: string, send: string, groupFrom?: string) => callCapability<HeldSend>("mail.draft.send", { mailbox, draft, send, groupFrom, undo: true }),
  undo: (mailbox: string, send: string) => callCapability<{ cancelled: boolean }>("mail.outbox.undo", { mailbox, send }),
  retryHeld: (mailbox: string, send: string) => callCapability<HeldSend>("mail.outbox.retry", { mailbox, send }),
  undoPreference: () => callCapability<MailUndoPreference>("mail.undo.preference.get"),
  setUndoPreference: (seconds: MailUndoSeconds | null, saved: MailUndoPreference) =>
    callCapability<MailUndoPreference>("mail.undo.preference.update", { seconds, expectedVersion: saved.version, expectedWorkspace: saved.workspace, expectedMember: saved.member }),
  heldStatus: (mailbox: string, send: string) => callCapability<{ state: string; outcome?: SendOutcome; error?: string; uncertain?: boolean }>("mail.outbox.get", { mailbox, send }),
  discardDraft: (mailbox: string, draft: string) => callCapability("mail.draft.discard", { mailbox, draft }),
  folders: (mailbox: string) => callCapability<MailFolderList>("mail.folder.list", { mailbox }),
  createLabel: (mailbox: string, name: string) => callCapability<{ label: MailLabel }>("mail.label.create", { mailbox, name }),
  renameLabel: (mailbox: string, label: string, name: string) => callCapability<{ label: MailLabel }>("mail.label.rename", { mailbox, label, name }),
  deleteLabel: (mailbox: string, label: string) => callCapability("mail.label.delete", { mailbox, label }),
  label: (mailbox: string, messages: string[], change: { add?: string[]; remove?: string[] }) => callCapability("mail.message.label", { mailbox, messages, ...change }),
  move: (mailbox: string, messages: string[], to: MailMove) => callCapability("mail.message.move", { mailbox, messages, to }),
  watch: (mailbox: string) => callCapability<{ until: number; every: number }>("mail.mailbox.watch", { mailbox }),
  deliverySearch: (input: { from?: string; recipient?: string; messageId?: string; after?: number; before?: number }) =>
    callCapability<{ sends: MailDelivery[]; keptDays: number }>("mail.admin.delivery.search", input),
  // BP22: aliases, POP/IMAP access policy, spam/virus/legal signature policy, org rules, gateway, sender blocking, mail merge, domain mailbox provisioning.
  aliases: async (mailbox?: string) => (await callCapability<{ aliases: MailAlias[] }>("mail.alias.list", mailbox ? { mailbox } : {})).aliases,
  addAlias: (alias: string, mailbox: string) => callCapability<{ alias: MailAlias }>("mail.alias.add", { alias, mailbox }),
  removeAlias: (alias: string) => callCapability<{ alias: string; mailbox: string; removed: boolean }>("mail.alias.remove", { alias }),
  accessPolicy: (input?: { mailbox?: string; protocol?: "imap" | "pop"; enforce?: boolean }) =>
    callCapability<MailAccessPolicy>("mail.access.policy.get", input ?? {}),
  setAccessPolicy: (input: { imapEnabled?: boolean; popEnabled?: boolean }) =>
    callCapability<MailAccessPolicy>("mail.access.policy.set", input),
  securityPolicy: () => callCapability<MailSecurityPolicy>("mail.security.policy.get"),
  setSecurityPolicy: (input: Partial<MailSecurityPolicy>) => callCapability<MailSecurityPolicy>("mail.security.policy.set", input),
  orgRules: async () => (await callCapability<{ rules: MailOrgRule[] }>("mail.org.rule.list")).rules,
  createOrgRule: (input: { name: string; direction: MailRuleDirection; enabled?: boolean; priority?: number; conditions: MailOrgRuleConditions; action: MailOrgRuleAction }) =>
    callCapability<{ rule: MailOrgRule }>("mail.org.rule.create", input),
  updateOrgRule: (input: { id: string; name?: string; direction?: MailRuleDirection; enabled?: boolean; priority?: number; conditions?: MailOrgRuleConditions; action?: MailOrgRuleAction }) =>
    callCapability<{ rule: MailOrgRule }>("mail.org.rule.update", input),
  deleteOrgRule: (id: string) => callCapability<{ id: string; deleted: boolean }>("mail.org.rule.delete", { id }),
  gateway: () => callCapability<MailGatewayConfig>("mail.gateway.get"),
  setGateway: (input: { enabled?: boolean; host?: string; port?: number; security?: "starttls" | "tls" | "none"; user?: string; secret?: string; from?: string; fromName?: string }) =>
    callCapability<MailGatewayConfig>("mail.gateway.set", input),
  testGateway: () => callCapability<{ ok: boolean; host?: string; port: number; security: string; detail: string }>("mail.gateway.test"),
  blockedSenders: async () => (await callCapability<{ senders: MailBlockedSender[] }>("mail.sender.list")).senders,
  blockSender: (sender: string, action: MailBlockedAction = "spam", mailbox?: string) =>
    callCapability<{ blocked: MailBlockedSender; moved: number }>("mail.sender.block", { sender, action, ...(mailbox ? { mailbox } : {}) }),
  unblockSender: (sender: string) => callCapability<{ sender: string; unblocked: boolean }>("mail.sender.unblock", { sender }),
  bulkSend: (input: { mailbox: string; send?: string; subject: string; text: string; textSuffix?: string; recipients: MailBulkRecipient[] } & Partial<Pick<Outgoing, "attachments" | "draft" | "keep" | "messages">>) =>
    callCapability<MailBulkSendOutcome>("mail.bulk.send", input),
  createMailbox: (input: { user: string; address: string; name?: string; requireVerifiedDomain?: boolean }) =>
    callCapability<{ user: string; address: string; domain: string; verifiedDomain: boolean; bound: boolean }>("mail.admin.mailbox.create", input),
  // BP23: organization bulk mail migration wizard and member self-service personal import jobs.
  importJobs: async () => (await callCapability<{ jobs: MailImportJobView[] }>("mail.import.job.list")).jobs,
  importJob: (jobId: string) => callCapability<MailImportJobView>("mail.import.job.get", { jobId }),
  createImportJob: (input: {
    name?: string; provider?: MailImportProviderPreset; host?: string; port?: number; security?: MailSecurity;
    folderMap?: Record<string, string>; csv?: string;
    items?: { sourceAddress: string; targetAddress: string; sourceUser?: string; password?: string; token?: string }[];
    runNow?: boolean;
  }) => callCapability<MailImportJobView>("mail.import.job.create", input),
  cancelImportJob: (jobId: string) => callCapability<MailImportJobView>("mail.import.job.cancel", { jobId }),
  retryImportJob: (jobId: string, credentials?: Record<string, { password?: string; token?: string }>) =>
    callCapability<MailImportJobView>("mail.import.job.retry", { jobId, ...(credentials ? { credentials } : {}) }),
  personalImportJobs: () => callCapability<MailImportPersonalListResult>("mail.import.personal.job.list"),
  startPersonalImportJob: (input: {
    sourceKind: "imap" | "mbox" | "eml"; targetAddress: string; name?: string;
    provider?: MailImportProviderPreset; host?: string; port?: number; security?: MailSecurity;
    sourceAddress?: string; sourceUser?: string; password?: string; token?: string;
    folderMap?: Record<string, string>; targetFolder?: string; content?: string;
    messages?: { filename?: string; folder?: string; content: string }[]; runNow?: boolean;
  }) => callCapability<MailImportJobView>("mail.import.personal.job.start", input),
  cancelPersonalImportJob: (jobId: string) => callCapability<MailImportJobView>("mail.import.personal.job.cancel", { jobId }),
  // BP24: Mail AI — compose draft/refine, contextual reply proposals, thread summary, Q&A side panel, meeting time suggestions, CRM context.
  aiDraft: (input: { mailbox: string; action?: MailAiDraftAction; prompt?: string; body?: string; subject?: string; tone?: MailAiTone; recipients?: string[]; includeCrmContext?: boolean }) =>
    callCapability<MailAiDraftResult>("mail.ai.draft", input),
  aiReply: (input: { mailbox: string; message: string; mode?: MailAiReplyMode; instructions?: string; currentDraft?: string; tone?: MailAiTone; includeCrmContext?: boolean; saveDraft?: boolean }) =>
    callCapability<MailAiReplyResult>("mail.ai.reply", input),
  aiSummarize: (mailbox: string, message: string, maxBullets?: number) =>
    callCapability<MailAiSummaryResult>("mail.ai.summarize", { mailbox, message, ...(maxBullets ? { maxBullets } : {}) }),
  aiAsk: (input: { mailbox: string; question: string; message?: string; includeCrmContext?: boolean }) =>
    callCapability<MailAiAskResult>("mail.ai.ask", input),
  aiSuggestTimes: (input: { mailbox: string; message: string; durationMinutes?: number; daysAhead?: number; maxSlots?: number; timeZone?: string; title?: string }) =>
    callCapability<MailAiSuggestTimesResult>("mail.ai.times.suggest", input),
  aiCrmContext: (input: { mailbox?: string; message?: string; email?: string; domain?: string; query?: string; connectorId?: string; limit?: number }) =>
    callCapability<MailAiCrmContextResult>("mail.ai.crm.context", input),
  // BP42: live DNS deliverability verification, copy-paste DNS records, and outside diagnostic test send.
  deliverabilityRecords: (input: { domain?: string; mailHost?: string; outboundIp?: string; dkimSelector?: string } = {}) =>
    callCapability<DeliverabilityRecordsAnswer>("mail.deliverability.records", input),
  deliverabilityCheck: (input: { domain?: string; mailHost?: string; outboundIp?: string; dkimSelector?: string; checkMtaStsPolicy?: boolean } = {}) =>
    callCapability<DeliverabilityReport>("mail.deliverability.check", input),
  deliverabilityTestSend: (input: { to: string; from?: string; domain?: string; subject?: string }) =>
    callCapability<DeliverabilityTestSendOutcome>("mail.deliverability.test", input),
  // BP40: external mail accounts policy and explicit sync.
  externalPolicy: () => callCapability<MailExternalPolicy>("mail.external.policy.get"),
  setExternalPolicy: (input: { allowed?: boolean; providers?: MailConnectKind[] }) =>
    callCapability<MailExternalPolicy>("mail.external.policy.set", input),
  syncExternal: (mailbox: string) => callCapability<MailExternalSyncResult>("mail.external.sync", { mailbox }),
  // Decision 0105: per-user application passwords for external IMAP/POP/SMTP clients.
  appPasswords: () => callCapability<MailAppPassword[]>("mail.app.password.list"),
  createAppPassword: (name: string) => callCapability<MailAppPasswordCreated>("mail.app.password.create", { name }),
  revokeAppPassword: (id: string) => callCapability<{ id: string; revoked: boolean }>("mail.app.password.revoke", { id }),
};

/** A file's bytes in base64, as the capabilities take them. */
export function base64Of(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
export function blobOf(content: string, type: string): Blob {
  const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
  return new Blob([bytes], { type });
}
