import { proofreadingChanges } from "./proofreading.ts";
import { messageStars } from "./stars.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Availability } from "@open-workspace/core/capability";
import type { ModelService } from "@open-workspace/server-core/models";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { ConfirmedAct } from "@open-workspace/core/request";
import {
  cardLinksOf, finalDeliveryStatuses, isTestAddress, MAILBOX_RESOURCE, MAIL_ATTACHMENTS_LIMIT, MAIL_WRITING_USE, type MailWritingInput, MAIL_TEST_COMMAND, MAIL_TEST_DOMAIN, MAIL_TEST_PEOPLE, mailAbilities, mailConditions,
  type MailAbility, type MailAbilityState, type MailAttachment, type MailboxAccess, type MailCheck, type MailConnectionTest, type Mailbox, type MailMessage,
  type MailDraft, type MailFolderList, type MailLabel, type MailMove,
  type MailOverview, type MailProvider, type MailProviderKind, type MailSearch, type MailStatus, type OutgoingMessage, type SendOutcome, type SharedMailbox,
  type DeliveryRecord, type MailCard, type ReportedDelivery, type MailCardCheck, type MailDelivery, type MailPreview,
} from "@open-workspace/mail-contracts";
import { signatureChanged, type SignatureUpdate } from "@open-workspace/mail-contracts/signature";
import { vacationChanged, type VacationUpdate } from "@open-workspace/mail-contracts/vacation";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { cleanHtml, fillPictures } from "./html.ts";
import { addressesOf, parseMessage } from "./mime.ts";
import { readMsg } from "./msg.ts";
import { remoteFetcher, type RemoteFetch } from "./remote.ts";
import { reconnectError, type MailAccounts } from "./accounts.ts";
import { gmailReasons } from "./providers/gmail.ts";
import { imapReasons } from "./providers/imap.ts";
import { microsoftReasons } from "./providers/microsoft.ts";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { FlowTaskReviewers, OrganizationTaskReview, ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { confirmedActOf, holdToConfirmed, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { StalwartClient, stalwartProvider } from "./providers/stalwart.ts";
import type { ImapFeatures, MailBindingRecord, MailDeliverySearch, MailRepository, MailSendRecord } from "./repository.ts";
import type { MailRegions } from "./residency.ts";
import type { MailSettings } from "./settings.ts";

/*
 * What Mail does in E1 (MAIL-001 to MAIL-004, MAIL-010, MAIL-011): says how the organization's mail stands, shows its
 * administrators the instance with its domains and accounts, tests the connection, and lists the mailboxes a person may
 * use. In test mode the test sends a message from Alice to Bob and one outside the demonstration domain, which the
 * instance must refuse (MAT-01). Web Mail, sending once and the stored bindings come with E2.
 */

const ownsSettings = (row: MailBindingRecord) => row.provider === "stalwart" && row.state === "active" && !row.via && (!row.kind || row.kind === "personal");

/** Where the test sends to check that mail leaves no further than the demonstration domain: `.invalid` never resolves. */
export const OUTSIDE_ADDRESS = "check@outside.invalid";
/** How long a message from Alice may take to reach Bob: MAIL-091's five seconds. */
const ARRIVAL_MS = 5_000;
/** An address as Web Mail takes it: one @, something on both sides, no spaces or angle brackets. */
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** What a person gives to send: the message without the workspace's ids, and new files as base64. */
export interface SendInput {
  mailbox: string;
  send?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  attachments?: { name: string; type?: string; content: string }[];
  /** E4: messages of the same mailbox to attach whole, each as an .eml file (MAIL-040). */
  messages?: string[];
  /** E2: the draft the message was written in: its files are attached (those `keep` names, or all), and it is discarded once sent. */
  draft?: string;
  keep?: string[];
}
export interface ReplyInput extends SendInput { message: string; all?: boolean; ifUnanswered?: boolean }
/** What a draft holds as a person writes it (MAIL-023): recipients not yet whole addresses are left out of it. */
export interface DraftInput {
  mailbox: string;
  draft?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  attachments?: SendInput["attachments"];
  keep?: string[];
  reply?: string;
}
export interface ForwardInput extends SendInput { message: string }

const normalized = (list: string[] | undefined) => [...new Set((list ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
function replyRecipients(message: MailMessage, mailbox: string): string[] {
  if (message.from === mailbox) return normalized(message.to);
  return normalized(message.replyTo.length ? message.replyTo : [message.from]).filter(address => address !== mailbox);
}
const prefixed = (prefix: string, subject: string) => new RegExp(`^${prefix}:`, "i").test(subject.trim()) ? subject.trim() : `${prefix}: ${subject.trim()}`;
const quoted = (text: string) => text.split("\n").map((line) => `> ${line}`).join("\n");
const DAY = 24 * 60 * 60 * 1000;
/** HTML larger than this is not cleaned and shown: the message's text is, as a mail program shows a message too large. */
const HTML_LIMIT = 2 * 1024 * 1024;
/** How many of a message's remote pictures are fetched on one request, and how much they may weigh together. */
const REMOTE_PICTURES = 50;
const REMOTE_TOTAL = 20 * 1024 * 1024;
/** How many sends of an Admin search ask the mail server again for deliveries still under way. */
const REFRESHED = 20;
type SenderAuthority = { grant: string; review: OrganizationTaskReview };
/**
 * What a send sends, as its confirmation shows and binds it (AGP-031): every recipient, the files with a version each,
 * and, bound without being shown, the sender, the headers each recipient is in, the subject and a digest of the text.
 * Made from the message itself, so that the confirmation and the send compare one and the same thing.
 */
export function confirmedSend(from: string, message: Omit<OutgoingMessage, "send" | "messageId" | "from">, senderGrant?: SenderAuthority): ConfirmedAct {
  const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
  const attachments = (message.attachments ?? []).map((file) => "bytes" in file
    ? { id: digest(file.bytes).slice(0, 32), name: file.name, version: `sha256:${digest(file.bytes)}` }
    : { id: file.blobId, name: file.name, version: `${file.size}` });
  const to = message.to, cc = message.cc ?? [], bcc = message.bcc ?? [];
  return {
    shown: { recipients: [...new Set([...to, ...cc, ...bcc])], ...(attachments.length ? { attachments } : {}) },
    bound: { from, ...(senderGrant && { senderGrant }), to, cc, bcc, subject: message.subject, text: digest(message.text), inReplyTo: message.inReplyTo ?? null },
  };
}

/** A file name for a message: its subject without what file systems refuse, and .eml. */
export const emlName = (subject: string) => `${subject.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim().slice(0, 100) || "message"}.eml`;
/** Whether a file is a whole message the workspace reads: an .eml, by its type or its name (MAIL-040). */
const isEml = (file: MailAttachment) => file.type.toLowerCase() === "message/rfc822" || /\.eml$/i.test(file.name);
/** Outlook's own format, an OLE compound file: passed on as it is, and read in place with msg.ts (MAIL-040). */
const isMsg = (file: MailAttachment) => file.type.toLowerCase() === "application/vnd.ms-outlook" || /\.msg$/i.test(file.name);
/** A message attached to a message, read: an .eml's or an Outlook .msg's, in one shape for the preview. */
interface AttachedMessage {
  from: string; to: string[]; cc: string[]; subject: string; date?: number; text: string;
  /** Its HTML as written, for cleanHtml. */
  html?: string;
  attachments: (MailAttachment & { part: string; bytes: Uint8Array })[];
}
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
/** A label's name: 1 to 200 characters, its spaces run together and none at either end. */
function labelName(name: string) {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 200) throw new WorkspaceError("invalid_input", "A label's name is 1 to 200 characters.");
  return clean;
}

export const activeOrganizationSender = (binding: MailBindingRecord) =>
  binding.provider === "stalwart" && binding.kind === "organization-sender" && binding.state === "active" && !!binding.senderGrant;

export function createMail(deps: {
  settings: MailSettings;
  models?: Pick<ModelService, "generate" | "available">;
  registry?: Pick<CapabilityRegistry, "check">;
  provider: ReturnType<typeof stalwartProvider>;
  /** E3: the providers of the mailboxes people connect themselves, and those connections. */
  providers?: Partial<Record<Exclude<MailProviderKind, "stalwart">, MailProvider>>;
  accounts?: MailAccounts;
  serviceAccounts?: ServiceAccounts;
  memberships?: Pick<Memberships, "of" | "withTransactionReads">;
  trustedDomains?: TrustedDomains;
  reviewers?: () => FlowTaskReviewers | undefined;
  repository: MailRepository;
  events?: Events;
  audit?: AuditRepository;
  /** Who people of the organization are, by id; someone not a member is left out. */
  activeMember?: (workspace: string, user: string, committing: boolean) => Promise<boolean>;
  people?: (workspace: string, ids: string[]) => Promise<{ id: string; name: string }[]>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** E4: Drive, for the cards of the files a message links to and whether recipients may open them (MAIL-050). */
  documents?: Documents;
  /** E4: the workspace's own address, which a card's link starts with. */
  origin?: () => string | undefined;
  /** E4: how the workspace fetches a remote picture a reader asked for (MAIL-060); tests give their own. */
  fetchRemote?: RemoteFetch;
  /** E2: how often a watched inbox is looked at for new mail; tests give their own. */
  watchEveryMs?: number;
  /** G7: where each provider keeps the organization's mail, against its residency policy (G9). */
  regions?: MailRegions;
}) {
  const { settings, provider, repository } = deps;
  const now = deps.now ?? Date.now;
  const setMessageStar = messageStars(repository, deps.events, now);
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchRemote = deps.fetchRemote ?? remoteFetcher();

  /** Why a provider cannot do something, as each declares it (COM-08). */
  const REASONS: Partial<Record<MailProviderKind, Partial<Record<string, string>>>> = { gmail: gmailReasons, microsoft: microsoftReasons, imap: imapReasons };
  function providerFor(kind: MailProviderKind): MailProvider {
    if (kind === "stalwart") return provider;
    const found = deps.providers?.[kind];
    if (!found) throw new WorkspaceError("not_configured", `This server does not reach ${kind} mailboxes.`);
    return found;
  }
  /** G7: what a provider keeps of time and language, and where, as it declares it (GLB-054). */
  const regionalOf = (kind: MailProviderKind) => {
    const regional = (kind === "stalwart" ? provider : deps.providers?.[kind])?.regional;
    return regional ? { regional } : {};
  };
  /** The same, with the region it keeps this organization's mail in and whether its policy allows that, as the menu shows it. */
  const regionalFor = async (context: ExecutionContext, kind: MailProviderKind) => {
    const declared = (kind === "stalwart" ? provider : deps.providers?.[kind])?.regional;
    const placed = deps.regions ? await deps.regions.of(context, kind) : {};
    return declared ? { regional: { ...declared, ...placed } } : {};
  };
  const abilitiesOf = (kind: MailProviderKind, features?: ImapFeatures): MailAbilityState[] => kind === "stalwart" ? abilities(true) : mailAbilities.map((ability) => {
    const found = deps.providers?.[kind];
    const discover = kind === "imap" && (ability === "push" || ability === "drafts" || ability === "archive" || ability === "trash");
    if (discover && !features) return { ability, available: false, reason: "Use Add another mailbox, choose Other mail (IMAP) and reconnect this address to check its server features." };
    const supported = discover ? features?.[ability] : found?.abilities[ability];
    return supported ? { ability, available: true } : { ability, available: false, reason: REASONS[kind]?.[ability] ?? "This provider does not offer it." };
  });

  function abilities(on: boolean): MailAbilityState[] {
    return mailAbilities.map((ability) => on && provider.abilities[ability]
      ? { ability, available: true }
      : { ability, available: false, reason: on ? "Stalwart does not offer it." : "The organization's mail server is not set up or does not answer." });
  }

  async function status(context: ExecutionContext): Promise<MailStatus> {
    const selfHosted = await settings.selfHosted(context.workspace);
    const mode = await settings.mode(context.workspace);
    const connect = deps.accounts ? { connect: await deps.accounts.options(context.workspace) } : {};
    if (mode === "off") {
      return {
        selfHosted, mode, configured: false, ready: false, abilities: abilities(false), ...connect,
        reason: selfHosted ? "The organization has no mail server. An administrator sets one in Admin › Apps › Mail." : "This deployment does not offer self-hosted mail.",
      };
    }
    const state = await provider.state(context.workspace);
    return { selfHosted, mode, configured: state.configured, ready: state.ready, ...(state.reason ? { reason: state.reason } : {}), provider: "stalwart", abilities: abilities(state.ready), ...connect };
  }

  /** The demonstration mailboxes, Alice first, as the instance holds them. */
  async function testMailboxes(client: StalwartClient) {
    const order = MAIL_TEST_PEOPLE.map((person) => `${person.local}@${MAIL_TEST_DOMAIN}`);
    const rank = (address: string) => order.includes(address) ? order.indexOf(address) : order.length;
    return (await client.accounts()).filter((account) => isTestAddress(account.address))
      .sort((left, right) => rank(left.address) - rank(right.address) || left.address.localeCompare(right.address))
      .map((account) => ({ address: account.address, name: MAIL_TEST_PEOPLE.find((person) => `${person.local}@${MAIL_TEST_DOMAIN}` === account.address)?.name ?? account.name }));
  }

  const isAdministrator = (context: ExecutionContext) => administers(context.role) || context.scopes.includes("admin");
  async function namesOf(workspace: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const found = unique.length && deps.people ? await deps.people(workspace, unique) : [];
    return new Map(found.map((person) => [person.id, person.name]));
  }
  async function configured(context: ExecutionContext) {
    if (await settings.mode(context.workspace) === "off") throw new WorkspaceError("not_configured", "The organization has no mail server. An administrator sets one in Admin › Apps › Mail.");
  }
  const conditions = (kind: MailProviderKind = "stalwart") => mailConditions.map((condition) => {
    const reason = (kind === "stalwart" ? provider : deps.providers?.[kind])?.unsupportedConditions?.[condition];
    return reason ? { condition, available: false, reason } : { condition, available: true };
  });

  /**
   * A person's own mailboxes, in the order the menu shows them: in test mode the administrators have Alice and Bob,
   * Alice first (MAIL-011); then those an administrator bound to them, oldest first.
   */
  async function personal(context: ExecutionContext): Promise<Mailbox[]> {
    if (context.actor.kind === "service") return [];
    const mode = await settings.mode(context.workspace);
    const found: Mailbox[] = [];
    const own = await regionalFor(context, "stalwart");
    const bindings = await repository.bindings(context.workspace, context.actor.id);
    const owned = new Set(bindings.filter(ownsSettings).map(row => row.address));
    const add = (address: string, name: string) => {
      if (!found.some((mailbox) => mailbox.address === address)) {
        found.push({ address, name, provider: "stalwart", kind: "personal", ...(owned.has(address) && { personalSettings: true }), rights: { read: true, sendAs: true, manage: true }, conditions: conditions(), abilities: abilitiesOf("stalwart"), ...own });
      }
    };
    if (mode === "test" && isAdministrator(context)) {
      const retained = new Set((await repository.bindings(context.workspace)).filter(row => row.retained || row.kind === "organization-sender").map(row => row.address));
      for (const { address, name } of await testMailboxes(await provider.client(context.workspace))) if (!retained.has(address)) add(address, name);
    }
    if (mode !== "off") for (const binding of bindings) {
      if (ownsSettings(binding)) add(binding.address, context.actor.name || binding.address);
      if (binding.provider === "stalwart" && binding.kind === "delegated" && binding.retained && owned.has(binding.via ?? "")) {
        const writable = ["sharedMailboxes", "sendAs", "manageAccounts", "drafts", "labels", "archive", "trash", "deliveryStatus", "stars"];
        const available = abilitiesOf("stalwart").map(entry => writable.includes(entry.ability)
          ? { ...entry, available: false, reason: "This retained mailbox is read-only." } : entry);
        found.push({ address: binding.address, name: binding.address, provider: "stalwart", kind: "delegated",
          rights: { read: true, sendAs: false, manage: false }, conditions: conditions(), abilities: available, ...own });
      }
    }
    // E3: the mailboxes the person connected at Gmail, Microsoft 365 or by IMAP, after the organization's own; one that
    // waits to be reconnected is listed with its state, so that the menu can say so (MAT-06).
    for (const binding of bindings) {
      if (binding.provider === "stalwart" || binding.kind === "organization-sender" || found.some((mailbox) => mailbox.address === binding.address)) continue;
      const kind = binding.kind ?? "personal";
      found.push({
        address: binding.address, name: binding.name || binding.address, provider: binding.provider, kind,
        // A mailbox Microsoft 365 shares is read and sent as with what Microsoft allows, which it decides at each call; one
        // delegated in Gmail is read and sent from as Gmail lets delegates, which Google is asked about each hour (MAIL-025).
        rights: { read: true, sendAs: true, manage: false }, conditions: conditions(binding.provider), abilities: abilitiesOf(binding.provider, binding.server?.features), ...await regionalFor(context, binding.provider),
        state: binding.state,
      });
    }
    return found;
  }

  /** The mailboxes the caller may use (MAIL-022): their own first, then the shared ones they may read. */
  async function mailboxes(context: ExecutionContext): Promise<Mailbox[]> {
    if (context.actor.kind === "service") return [];
    const own = await personal(context);
    const shared: Mailbox[] = [];
    for (const member of await repository.memberships(context.workspace, context.actor.id)) {
      if (!member.read || own.some((mailbox) => mailbox.address === member.address)) continue;
      const record = await repository.sharedMailbox(context.workspace, member.address);
      if (!record) continue;
      if (await settings.mode(context.workspace) === "off") continue;
      shared.push({ address: record.address, name: record.name, provider: record.provider, kind: "shared", rights: { read: member.read, sendAs: member.sendAs, manage: member.manage }, conditions: conditions(), abilities: abilitiesOf("stalwart"), ...await regionalFor(context, "stalwart") });
    }
    return [...own, ...shared];
  }

  async function ownStalwartMailbox(context: ExecutionContext, address: string) {
    const rows = await repository.bindings(context.workspace, context.actor.id);
    const own = rows.some(row => row.address === address && ownsSettings(row));
    if (!own || await settings.mode(context.workspace) === "off") {
      throw new WorkspaceError("forbidden", "Settings require your own active Stalwart mailbox.");
    }
    await deps.regions?.check(context, "stalwart");
  }

  /** The stored mailbox through which a person reaches shared ones at the provider: their first own one there. */
  async function viaOf(workspace: string, user: string) {
    return (await repository.bindings(workspace, user)).find(ownsSettings)?.address;
  }

  /**
   * Whether the caller may use a mailbox for what they ask, checked on the server for each call (MAIL-004), and how
   * the provider reaches it. A mailbox they may not use is refused the same way whether it exists or not.
   */
  async function use(context: ExecutionContext, address: string, need: "read" | "sendAs" | "modify" = "read"): Promise<{ mailbox: Mailbox; access: MailboxAccess }> {
    if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "An organization sending address does not grant mailbox access.");
    const wanted = address.trim().toLowerCase();
    const own = await personal(context);
    const mine = own.find((mailbox) => mailbox.address === wanted);
    if (mine?.state === "reconnect") {
      const binding = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === wanted);
      throw reconnectError(wanted, binding?.reason);
    }
    if (mine && mine.provider !== "stalwart") {
      const binding = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === wanted);
      return { mailbox: mine, access: { address: wanted, owner: context.actor.id, ...(binding?.via ? { via: binding.via } : {}) } };
    }
    if (mine?.kind === "delegated") {
      if (need !== "read") throw new WorkspaceError("forbidden", "This retained mailbox is read-only.");
      const bindings = await repository.bindings(context.workspace, context.actor.id);
      const binding = bindings.find(row => row.address === wanted && row.provider === "stalwart" && row.kind === "delegated");
      if (!binding?.retained || !binding.via || !bindings.some(row => row.address === binding.via && ownsSettings(row))) {
        throw new WorkspaceError("forbidden", "The successor no longer has this retained mailbox.");
      }
      return { mailbox: mine, access: { address: wanted, via: binding.via, retained: binding.retained } };
    }
    if (mine) return { mailbox: mine, access: { address: wanted } };
    // Not one the person connected: it is the organization's mail server's, which may not be set up.
    await configured(context);
    const member = (await repository.memberships(context.workspace, context.actor.id)).find((entry) => entry.address === wanted);
    const record = member && await repository.sharedMailbox(context.workspace, wanted);
    if (!member || !record || !(member.read || member.sendAs)) {
      throw new WorkspaceError("forbidden", `You may not use the mailbox ${wanted}. mail.mailbox.list names the ones you may.`, { hintCapabilities: ["mail.mailbox.list"] });
    }
    if (need !== "sendAs" && !member.read) throw new WorkspaceError("forbidden", `You may send as ${wanted} but not read its mail.`);
    if (need === "sendAs" && !member.sendAs) throw new WorkspaceError("forbidden", `You may read ${wanted} but not send as it. Someone who manages it can let you.`);
    const via = await viaOf(context.workspace, context.actor.id) ?? own[0]?.address;
    if (!via) throw new WorkspaceError("precondition_failed", `You reach ${wanted} through a mailbox of your own on the organization's mail server, and you have none. An administrator gives you one in Admin › Apps › Mail.`);
    return {
      mailbox: { address: record.address, name: record.name, provider: record.provider, kind: "shared", rights: { read: member.read, sendAs: member.sendAs, manage: member.manage }, conditions: conditions(), abilities: abilitiesOf("stalwart"), ...regionalOf("stalwart") },
      access: { address: wanted, via },
    };
  }

  function addresses(list: string[] | undefined, field: string) {
    const found = normalized(list);
    const wrong = found.filter((entry) => !ADDRESS.test(entry));
    if (wrong.length) throw new WorkspaceError("invalid_input", `${field} holds ${wrong.join(", ")}, which ${wrong.length === 1 ? "is not an address" : "are not addresses"}.`);
    return found;
  }
  function files(given: SendInput["attachments"]) {
    const decoded = (given ?? []).map((file) => ({ name: file.name.trim() || "attachment", type: file.type?.trim() || "application/octet-stream", bytes: new Uint8Array(Buffer.from(file.content, "base64")) }));
    return decoded;
  }
  function checkSize(attachments: OutgoingMessage["attachments"]) {
    const total = (attachments ?? []).reduce((sum, file) => sum + ("bytes" in file ? file.bytes.byteLength : file.size), 0);
    if (total > MAIL_ATTACHMENTS_LIMIT) throw new WorkspaceError("invalid_input", `The files weigh ${Math.ceil(total / 1024 / 1024)} MB together; a message carries at most ${MAIL_ATTACHMENTS_LIMIT / 1024 / 1024} MB. Share a bigger file from Drive instead.`);
  }

  /** One message of a mailbox, read with the caller's right to read it. */
  async function original(context: ExecutionContext, mailbox: Mailbox, access: MailboxAccess, id: string, onlyLatest?: { send?: string }): Promise<MailMessage> {
    const thread = await providerFor(mailbox.provider).thread(context.workspace, access, id);
    const found = thread?.messages.find((message) => message.id === id);
    if (!found) throw new WorkspaceError("not_found", `The mailbox ${access.address} has no message ${id}.`);
    if (onlyLatest) {
      if (!thread!.historyComplete) throw new WorkspaceError("unsupported", "The mailbox cannot verify an unanswered message without its complete conversation.");
      const latest = thread!.messages.findLast(message => !message.draft && !message.folders.includes("trash"));
      if (latest?.id !== id || !found.folders.includes("inbox")) {
        // A retry can see its own already delivered reply. The sending ledger still verifies the exact content.
        const prior = onlyLatest.send && await repository.send(context.workspace, onlyLatest.send);
        if (!prior || prior.user !== context.actor.id || prior.mailbox !== mailbox.address ||
            !thread!.messages.some(message => message.folders.includes("sent") && message.messageId === prior.messageId))
          throw new WorkspaceError("conflict", "This message is no longer the unanswered message in your inbox.");
      }
    }
    return found;
  }

  /**
   * Sends once (MAIL-021). The send is kept with its id and the Message-ID the workspace made before it is
   * submitted. The same id again answers the first outcome; after a timeout, the provider is asked for the message by
   * its Message-ID before anything is submitted again. The same id for another message is refused.
   */
  async function deliver(context: ExecutionContext, capability: string, kind: MailSendRecord["kind"], target: Target, input: SendInput, message: Omit<OutgoingMessage, "send" | "messageId" | "from">) {
    // A send its person confirmed sends what they approved or nothing (AGP-031, issue #479): the message compared is the
    // one handed to the mail server below, so a draft or a message read again after the approval cannot add anyone.
    holdToConfirmed(context, confirmedSend(target.mailbox.address, message, target.senderGrant));
    const id = input.send?.trim() || randomUUID();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new WorkspaceError("invalid_input", "A send's id is 1 to 128 letters, digits, dots, colons, hyphens or underscores.");
    if (!message.to.length && !message.cc?.length && !message.bcc?.length) throw new WorkspaceError("invalid_input", "Name at least one recipient.");
    await deps.trustedDomains?.checkAddresses(context.workspace, [...message.to, ...message.cc ?? [], ...message.bcc ?? []], "message");
    checkSize(message.attachments);
    const from = target.mailbox.address;
    const fingerprint = createHash("sha256").update(JSON.stringify([kind, from, message.to, message.cc ?? [], message.bcc ?? [], message.subject, message.text, message.inReplyTo ?? "",
      (message.attachments ?? []).map((file) => "bytes" in file ? createHash("sha256").update(file.bytes).digest("hex") : file.blobId)])).digest("hex");
    const at = now();
    const fresh: MailSendRecord = {
      workspace: context.workspace, id, user: context.actor.id, mailbox: from, from, messageId: `${randomUUID()}@${from.slice(from.lastIndexOf("@") + 1)}`,
      kind, fingerprint, state: "pending", createdAt: at, updatedAt: at,
    };
    const kept = await repository.addSend(fresh) ? undefined : await repository.send(context.workspace, id);
    if (kept && (kept.user !== context.actor.id || kept.fingerprint !== fingerprint)) {
      throw new WorkspaceError("conflict", `The send id ${id} names another message. Give each message its own id, and the same id only to try the same message again.`);
    }
    if (kept?.outcome) return kept.outcome;
    const record = kept ?? fresh;
    let outcome: SendOutcome;
    try {
      // A copy of what is sent is kept at the provider: its region must be one the organization's policy allows (GLB-054).
      await deps.regions?.check(context, target.mailbox.provider);
      // Mail may have lost its grant while the message or its attachments were being prepared.
      const authorize = context.actor.kind === "service" ? async () => {
        const current = await newSender(context, input);
        holdToConfirmed(context, confirmedSend(from, message, current.senderGrant));
      } : undefined;
      outcome = await providerFor(target.mailbox.provider).send(context.workspace, target.access, { ...message, send: id, messageId: record.messageId, from }, { retry: Boolean(kept), authorize });
    } catch (error) {
      // Not answered in time, the message may have gone: the send stays, and trying it again looks for it first.
      if (error instanceof WorkspaceError && error.code === "unavailable") {
        throw new WorkspaceError("unavailable", `${error.message} The message may have been sent. Try again with the same send id (${id}): it is looked for first and never sent twice.`, { retryable: true, detail: { send: id } });
      }
      if (!kept) await repository.removeSend(context.workspace, id);
      throw error;
    }
    await repository.updateSend({ ...record, state: outcome.state, outcome, updatedAt: now() });
    // E2: the draft it was written in goes once it went (MAIL-023); one gone already is not an error.
    const draft = input.draft && outcome.state !== "refused" ? input.draft : undefined;
    if (draft) await providerFor(target.mailbox.provider).discardDraft?.(context.workspace, target.access, draft).catch(() => undefined);
    await deps.events?.publish(context, "mail.message.sent", {
      mailbox: from, send: id, messageId: record.messageId, kind, state: outcome.state, recipients: outcome.recipients.length, shared: target.mailbox.kind !== "personal",
      ...(draft ? { draft } : {}),
    }, { subject: from });
    if (draft) await deps.events?.publish(context, "mail.draft.changed", { mailbox: from, draft, state: "sent" }, { subject: from });
    // E4: what the mail server said of each recipient, where it says anything (MAIL-030, MAIL-032).
    if (providerFor(target.mailbox.provider).abilities.deliveryStatus) {
      const reported = reportedOf(outcome);
      if (reported.length) await recordDelivery(context, record, reported);
    }
    await prune(context.workspace);
    if (target.mailbox.kind !== "personal") {
      // MAIL-024, MAIL-062: who really sent as the shared or delegated address, and which one, without the message's content.
      await deps.audit?.add({
        id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability, outcome: "done", requestId: context.requestId,
        ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}), ...(context.delegation ? { delegation: context.delegation } : {}),
        operation: { service: "mail", onBehalfOf: from, resource: { workspace: context.workspace, type: MAILBOX_RESOURCE, id: from } },
      }).catch(() => undefined);
    }
    return outcome;
  }

  // --- E2: drafts, labels, archive and the Trash, counts, new mail (MAIL-023) ----------------------------------------

  /** Why a provider cannot do something, as it declares it (COM-08). */
  const reasonOf = (kind: MailProviderKind, ability: MailAbility) => REASONS[kind]?.[ability] ?? (kind === "stalwart" ? "Stalwart does not offer it." : "This provider does not offer it.");
  /** What a provider does for an ability, or `unsupported` with why where it does not. */
  function able<K extends "star" | "folders" | "createLabel" | "renameLabel" | "deleteLabel" | "label" | "move" | "saveDraft" | "discardDraft">(mailbox: Mailbox, ability: MailAbility, method: K): NonNullable<MailProvider[K]> {
    const found = providerFor(mailbox.provider);
    const run = found[method];
    const unavailable = mailbox.abilities?.find(entry => entry.ability === ability && !entry.available);
    if (!found.abilities[ability] || unavailable || !run) throw new WorkspaceError("unsupported", `${mailbox.address}: ${unavailable?.reason ?? reasonOf(mailbox.provider, ability)}`);
    return (run as (...args: unknown[]) => unknown).bind(found) as NonNullable<MailProvider[K]>;
  }
  /** A send given an id that already went answers its outcome again, before anything it names is read (MAIL-021). */
  async function sentAlready(context: ExecutionContext, send: string | undefined) {
    const kept = send?.trim() ? await repository.send(context.workspace, send.trim()) : undefined;
    return kept?.outcome && kept.user === context.actor.id ? kept.outcome : undefined;
  }
  /** A draft of the mailbox, read with the caller's right to it; a message that is not a draft is not one. */
  async function draftOf(context: ExecutionContext, mailbox: Mailbox, access: MailboxAccess, id: string): Promise<MailDraft> {
    const message = await original(context, mailbox, access, id);
    if (!message.draft) throw new WorkspaceError("not_found", `The message ${id} is not a draft. mail.message.search with folder drafts lists the drafts.`);
    return {
      id: message.id, from: message.from || mailbox.address, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject, text: message.text, attachments: message.attachments,
      ...(message.inReplyTo[0] ? { inReplyTo: message.inReplyTo[0] } : {}), ...(message.references.length ? { references: message.references } : {}), savedAt: message.receivedAt,
    };
  }
  /** The files of the draft a message is sent from: those `keep` names, or all of them. */
  async function draftFiles(context: ExecutionContext, target: { mailbox: Mailbox; access: MailboxAccess }, input: SendInput): Promise<MailAttachment[]> {
    if (!input.draft) return [];
    const draft = await draftOf(context, target.mailbox, target.access, input.draft);
    return draft.attachments.filter((file) => !input.keep || input.keep.includes(file.blobId));
  }
  const valid = (list: string[] | undefined) => normalized(list).filter((entry) => ADDRESS.test(entry));

  /*
   * What each way of sending sends, worked out from the input and from what it points at now: the draft's files,
   * the answered message's sender and recipients, the forwarded message. Sending and a confirmation of the send both
   * work it out here, so that what a person approves is what goes (AGP-031).
   */
  type Composed = Omit<OutgoingMessage, "send" | "messageId" | "from">;
  type Target = { mailbox: Mailbox; access: MailboxAccess; senderGrant?: SenderAuthority };
  async function newSender(context: ExecutionContext, input: SendInput): Promise<Target> {
    if (context.actor.kind !== "service") return use(context, input.mailbox, "sendAs");
    const run = context.flowStep?.organizationReviewRun;
    const address = input.mailbox.trim().toLowerCase();
    const review = run && context.channel === "automation" ? await deps.reviewers?.()?.forRun(context.workspace, run, context.actor.id) : undefined;
    if (!review?.approvers.length || input.draft || input.messages?.length)
      throw new WorkspaceError("forbidden", "Only a reviewed organization workflow may compose new mail from its own assigned address.");
    await configured(context);
    const bindings = await repository.bindings(context.workspace, context.actor.id);
    const grant = bindings.find(row => activeOrganizationSender(row) && row.address === address)?.senderGrant;
    if (!grant)
      throw new WorkspaceError("forbidden", "This service account has no sending grant for that mailbox.");
    return { mailbox: { address, name: address, provider: "stalwart", kind: "personal", rights: { read: false, sendAs: true, manage: false } }, access: { address }, senderGrant: { grant, review } };
  }

  async function composedNew(context: ExecutionContext, target: Target, input: SendInput): Promise<Composed> {
    return {
      to: addresses(input.to, "to"), cc: addresses(input.cc, "cc"), bcc: addresses(input.bcc, "bcc"), subject: input.subject?.trim() ?? "", text: input.text ?? "",
      attachments: [...await draftFiles(context, target, input), ...files(input.attachments), ...await attachedMessages(context, input.mailbox, input.messages)],
    };
  }
  async function composedReply(context: ExecutionContext, target: Target, input: ReplyInput): Promise<Composed> {
    const reading = target.mailbox.rights.read ? target.access : (await use(context, input.mailbox, "read")).access;
    const message = await original(context, target.mailbox, reading, input.message, input.ifUnanswered ? { send: input.send } : undefined);
    const self = target.mailbox.address;
    const mine = message.from === self;
    const to = input.to ? addresses(input.to, "to") : replyRecipients(message, self);
    const cc = input.cc ? addresses(input.cc, "cc") : input.all ? normalized([...(mine ? [] : message.to), ...message.cc]).filter((entry) => entry !== self && !to.includes(entry)) : [];
    const written = input.text ?? "";
    return {
      to, cc, bcc: addresses(input.bcc, "bcc"), subject: prefixed("Re", input.subject ?? message.subject),
      text: `${written}\n\nOn ${new Date(message.receivedAt).toUTCString()}, ${message.from} wrote:\n${quoted(message.text)}`,
      ...(message.messageId ? { inReplyTo: message.messageId, references: [...message.references, message.messageId] } : {}),
      attachments: [...await draftFiles(context, target, input), ...files(input.attachments), ...await attachedMessages(context, input.mailbox, input.messages)],
    };
  }
  async function composedForward(context: ExecutionContext, target: Target, input: ForwardInput): Promise<Composed> {
    const reading = target.mailbox.rights.read ? target.access : (await use(context, input.mailbox, "read")).access;
    const message = await original(context, target.mailbox, reading, input.message);
    const header = ["---------- Forwarded message ---------", `From: ${message.from}`, `Date: ${new Date(message.receivedAt).toUTCString()}`, `Subject: ${message.subject}`, `To: ${message.to.join(", ")}`, ...(message.cc.length ? [`Cc: ${message.cc.join(", ")}`] : [])];
    return {
      to: addresses(input.to, "to"), cc: addresses(input.cc, "cc"), bcc: addresses(input.bcc, "bcc"), subject: prefixed("Fwd", input.subject ?? message.subject),
      text: `${input.text ?? ""}\n\n${header.join("\n")}\n\n${message.text}`,
      attachments: [...message.attachments as MailAttachment[], ...await draftFiles(context, target, input), ...files(input.attachments), ...await attachedMessages(context, input.mailbox, input.messages)],
    };
  }
  async function composedDraft(context: ExecutionContext, target: Target, id: string): Promise<{ draft: MailDraft; message: Composed }> {
    const draft = await draftOf(context, target.mailbox, target.access, id);
    return { draft, message: {
      to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, text: draft.text, attachments: draft.attachments,
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}), ...(draft.references?.length ? { references: draft.references } : {}),
    } };
  }

  /** Watched inboxes (E2): each looked at for new mail while someone keeps watching it, by workspace and address. */
  interface Watch { context: ExecutionContext; address: string; until: number; known?: Set<string>; newest: number; busy: boolean; again?: boolean; push?: AbortController; unsupported?: boolean; listening?: boolean; reconnectAt?: number; timer?: ReturnType<typeof setInterval> }
  const watches = new Map<string, Watch>();
  /** How long one call of mail.mailbox.watch keeps a mailbox watched; Web Mail calls it again before then. */
  const WATCH_MS = 5 * 60_000;
  /** How often a watched inbox is looked at (modules/mail/DESIGN.md, "Open"). */
  const LOOK_MS = deps.watchEveryMs ?? 15_000;
  function unwatch(key: string) {
    const watch = watches.get(key);
    if (watch?.timer) clearInterval(watch.timer);
    watch?.push?.abort();
    watches.delete(key);
  }
  /**
   * Looks at a watched inbox once: the messages there that were not before and came no earlier than the newest seen
   * are new, and published as mail.message.arrived. The first look only learns what is there. Whoever watches is
   * asked again each time whether they may read it, so access taken away stops the watch.
   */
  async function look(key: string) {
    const watch = watches.get(key);
    if (!watch) return;
    if (watch.busy) { watch.again = true; return; }
    if (now() > watch.until) return unwatch(key);
    watch.busy = true;
    try {
      const { mailbox, access } = await use(watch.context, watch.address);
      const incoming = providerFor(mailbox.provider);
      if (!watch.push && !watch.unsupported && incoming.watchInbox && mailbox.abilities?.some(entry => entry.ability === "push" && entry.available)) {
        const push = new AbortController();
        watch.push = push;
        watch.reconnectAt = now() + 25 * 60_000;
        const changed = () => { if (watches.get(key) === watch && !push.signal.aborted) void look(key); };
        void incoming.watchInbox(watch.context.workspace, access, push.signal, () => { if (!push.signal.aborted && watch.push === push) { watch.listening = true; changed(); } }, changed)
          .then(result => { if (result === "unsupported" && watch.push === push) watch.unsupported = true; })
          .catch(() => undefined).finally(() => { if (watch.push === push) { watch.listening = false; watch.push = undefined; } });
      }
      const page = await incoming.search(watch.context.workspace, access, { folder: "inbox", limit: 25 });
      if (watches.get(key) !== watch) return;
      if (watch.known) {
        const fresh = page.messages.filter((message) => !watch.known!.has(message.id) && message.receivedAt >= watch.newest);
        if (fresh.length) {
          await use(watch.context, watch.address);
          if (watches.get(key) !== watch) return;
          await deps.events?.publish(watch.context, "mail.message.arrived", { mailbox: mailbox.address, messages: fresh.map((message) => message.id) }, { subject: mailbox.address });
        }
      }
      watch.known = new Set([...page.messages.map((message) => message.id), ...[...watch.known ?? []].slice(-200)]);
      watch.newest = Math.max(watch.newest, ...page.messages.map((message) => message.receivedAt));
    } catch (error) {
      // One who may no longer read it, or a mailbox gone, ends the watch; a mail server that does not answer is asked again.
      if (error instanceof WorkspaceError && ["forbidden", "not_found", "not_configured", "precondition_failed"].includes(error.code)) unwatch(key);
    } finally {
      watch.busy = false;
      if (watch.again && watches.get(key) === watch) { watch.again = false; void look(key); }
    }
  }

  // --- E4: delivery records (MAIL-030, MAIL-031) ---------------------------------------------------------------------

  /**
   * Keeps what the mail server reported for each recipient of a send. A record changes only when the server says
   * something new; each new answer counts as an attempt, and a new state is published as mail.delivery.changed. What
   * its queue said (MAIL-031) is kept once the message has left the queue, but for when it would try next.
   */
  async function recordDelivery(context: ExecutionContext, send: MailSendRecord, reported: ReportedDelivery[]) {
    const before = new Map((await repository.deliveries(send.workspace, send.id)).map((entry) => [entry.recipient, entry]));
    const at = now();
    for (const entry of reported) {
      const recipient = entry.recipient.toLowerCase();
      const was = before.get(recipient);
      const final = finalDeliveryStatuses.includes(entry.status);
      const queue = {
        tries: entry.tries ?? was?.tries, nextAt: final ? undefined : entry.nextAt, queue: entry.queue ?? was?.queue, host: entry.host ?? was?.host,
      };
      const answered = !was || was.status !== entry.status || (was.reason ?? "") !== (entry.reason ?? "");
      const queueChanged = !was || was.tries !== queue.tries || was.nextAt !== queue.nextAt || was.queue !== queue.queue || was.host !== queue.host;
      if (!answered && !queueChanged) continue;
      await repository.putDelivery({
        workspace: send.workspace, send: send.id, recipient, status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}),
        attempts: (was?.attempts ?? 0) + (answered ? 1 : 0), firstAt: was?.firstAt ?? at, updatedAt: at,
        ...Object.fromEntries(Object.entries(queue).filter(([, value]) => value !== undefined)),
      });
      if (was?.status !== entry.status) {
        await deps.events?.publish(context, "mail.delivery.changed", {
          mailbox: send.mailbox, send: send.id, messageId: send.messageId, recipient, status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}),
        }, { subject: send.mailbox });
      }
    }
  }
  /** What the provider reported for each recipient as a send was submitted, for the records. */
  const reportedOf = (outcome: SendOutcome) => outcome.recipients.filter((recipient) => recipient.status).map((recipient) => ({
    recipient: recipient.address, status: recipient.status!,
    ...(recipient.reply && (recipient.status === "bounced" || recipient.status === "retrying") ? { reason: recipient.reply } : {}),
  }));
  /** How the mail server is asked about a send: as its mailbox, or for a shared one through the sender's own. */
  async function accessOfSend(send: MailSendRecord): Promise<MailboxAccess> {
    if (!await repository.sharedMailbox(send.workspace, send.mailbox)) return { address: send.mailbox };
    const via = await viaOf(send.workspace, send.user);
    return via ? { address: send.mailbox, via } : { address: send.mailbox };
  }
  /** A send's records, asking the mail server again first where a delivery is still under way. */
  async function refreshed(context: ExecutionContext, send: MailSendRecord) {
    const records = await repository.deliveries(send.workspace, send.id);
    const waiting = records.some((entry) => !finalDeliveryStatuses.includes(entry.status));
    if (!waiting || !send.outcome?.submission || !provider.delivery) return records;
    const reported = await provider.delivery(send.workspace, await accessOfSend(send), send.outcome.submission, send.outcome.envId).catch(() => undefined);
    if (!reported) return records;
    await recordDelivery(context, send, reported.filter((entry) => records.some((record) => record.recipient === entry.recipient)));
    return repository.deliveries(send.workspace, send.id);
  }
  const deliveryOf = (send: MailSendRecord, records: Awaited<ReturnType<MailRepository["deliveries"]>>): MailDelivery => ({
    send: send.id, mailbox: send.mailbox, messageId: send.messageId, user: send.user, sentAt: send.createdAt, available: true,
    recipients: records.map((entry): DeliveryRecord => ({
      send: send.id, recipient: entry.recipient, status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}), attempts: entry.attempts, at: entry.updatedAt, firstAt: entry.firstAt,
      ...(entry.tries !== undefined ? { tries: entry.tries } : {}), ...(entry.nextAt !== undefined ? { nextAt: entry.nextAt } : {}),
      ...(entry.queue ? { queue: entry.queue } : {}), ...(entry.host ? { host: entry.host } : {}),
    })),
  });
  /** Forgets the sends older than the organization keeps delivery records, with them (MAIL-031). */
  async function prune(workspace: string) {
    await repository.pruneSends(workspace, now() - (await settings.deliveryDays(workspace)) * DAY).catch(() => 0);
  }

  // --- E4: originals, cards, cleaning and remote content (MAIL-040, MAIL-050, MAIL-060, MAIL-064) --------------------

  /** The workspace's files a text links to, each as this reader may see it now (MAIL-050). Nothing of a file they may not open. */
  async function cardsOf(context: ExecutionContext, text: string): Promise<MailCard[]> {
    const origin = deps.origin?.();
    if (!origin) return [];
    const cards: MailCard[] = [];
    for (const { file, link } of cardLinksOf(text, origin).slice(0, 10)) {
      const found = await deps.documents?.find(callerOf(context), file).catch(() => undefined);
      cards.push(found ? { file, link, access: "open", name: found.name, kind: found.kind } : { file, link, access: "restricted" });
    }
    return cards;
  }
  /** A message as it leaves the server: its HTML cleaned, its remote pictures counted, its cards for the reader, what protects it. */
  async function shownMessage(context: ExecutionContext, message: MailMessage): Promise<MailMessage> {
    const { html: raw, ...rest } = message;
    const cleaned = raw && raw.length <= HTML_LIMIT ? cleanHtml(raw) : undefined;
    const cards = await cardsOf(context, `${message.text}\n${raw ?? ""}`);
    return { ...rest, ...(cleaned?.html ? { html: cleaned.html, remote: cleaned.remote.length } : {}), ...(cards.length ? { cards } : {}), protection: "ordinary" };
  }
  /** A message as an .eml file, read with the caller's right to read its mailbox. */
  async function emlOf(context: ExecutionContext, mailbox: Mailbox, access: MailboxAccess, id: string) {
    const kind = providerFor(mailbox.provider);
    if (!kind.original || !kind.abilities.original) throw new WorkspaceError("unsupported", `${mailbox.provider} does not give a message as it is.`);
    const message = await original(context, mailbox, access, id);
    const bytes = await kind.original(context.workspace, access, id);
    return { name: emlName(message.subject), type: "message/rfc822", bytes };
  }
  /** Messages of a mailbox attached whole while writing (MAIL-040). */
  async function attachedMessages(context: ExecutionContext, address: string, ids: string[] | undefined) {
    if (!ids?.length) return [];
    const { mailbox, access } = await use(context, address, "read");
    const found = [];
    for (const id of [...new Set(ids)].slice(0, 20)) found.push(await emlOf(context, mailbox, access, id));
    return found;
  }
  /** A file of a message with its bytes, checked against the message each time (MAIL-061). */
  async function fileOf(context: ExecutionContext, input: { mailbox: string; message: string; attachment: string }) {
    const { mailbox, access } = await use(context, input.mailbox);
    const found = (await original(context, mailbox, access, input.message)).attachments.find((file) => file.blobId === input.attachment);
    if (!found) throw new WorkspaceError("not_found", `The message has no file ${input.attachment}.`);
    return { mailbox, access, file: found, bytes: await providerFor(mailbox.provider).download(context.workspace, access, found) };
  }
  /**
   * An attached message read, or why it is not (MAIL-040): an .eml with the platform's MIME reader, an Outlook .msg
   * with its own reader in a worker (msg.ts). Both answer the same: headers, text, HTML as written, files by place.
   */
  async function readAttached(file: MailAttachment, bytes: Uint8Array): Promise<AttachedMessage> {
    if (isMsg(file)) {
      const read = await readMsg(bytes);
      return { ...read, attachments: read.files.map((entry, index) => ({ ...entry, part: String(index + 1), blobId: String(index + 1), size: entry.bytes.byteLength })) };
    }
    if (!isEml(file)) throw new WorkspaceError("unsupported", `${file.name} is not a message: only .eml and Outlook .msg files are opened in place.`);
    const parsed = parseMessage(bytes);
    const date = Date.parse(parsed.header("date") ?? "");
    return {
      from: addressesOf(parsed.header("from"))[0] ?? "", to: addressesOf(parsed.header("to")), cc: addressesOf(parsed.header("cc")),
      subject: parsed.header("subject") ?? "", ...(Number.isFinite(date) ? { date } : {}), text: parsed.text, ...(parsed.html ? { html: parsed.html } : {}), attachments: parsed.attachments,
    };
  }
  /** Fetches the given pictures through the workspace, a few at a time, within what they may weigh together. */
  async function fetchPictures(addresses: string[]) {
    const images: ({ index: number; type: string; content: string } | { index: number; problem: string })[] = [];
    let total = 0;
    let next = 0;
    const worker = async () => {
      for (let index = next++; index < addresses.length; index = next++) {
        try {
          const picture = await fetchRemote(addresses[index]);
          total += picture.bytes.byteLength;
          if (total > REMOTE_TOTAL) { images.push({ index, problem: `The message's pictures weigh more than ${REMOTE_TOTAL / 1024 / 1024} MB together.` }); continue; }
          images.push({ index, type: picture.type, content: Buffer.from(picture.bytes).toString("base64") });
        } catch (error) {
          images.push({ index, problem: (error as Error).message });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, addresses.length) }, worker));
    return images.sort((left, right) => left.index - right.index);
  }

  /** What the caller may manage of a shared mailbox: administrators all of them, members with the right theirs. */
  async function managed(context: ExecutionContext, address: string) {
    const wanted = address.trim().toLowerCase();
    const record = await repository.sharedMailbox(context.workspace, wanted);
    const member = (await repository.memberships(context.workspace, context.actor.id)).find((entry) => entry.address === wanted);
    // Who manages none of it is told so, whether it exists or not.
    if (!isAdministrator(context) && !member?.manage) throw new WorkspaceError("forbidden", `You do not manage ${wanted}.`);
    if (!record) throw new WorkspaceError("not_found", `There is no shared mailbox ${wanted}. mail.shared.list names them.`, { hintCapabilities: ["mail.shared.list"] });
    return record;
  }
  async function shown(context: ExecutionContext, address: string): Promise<SharedMailbox> {
    const record = await repository.sharedMailbox(context.workspace, address);
    if (!record) throw new WorkspaceError("not_found", `There is no shared mailbox ${address}.`);
    const members = await repository.members(context.workspace, address);
    const names = await namesOf(context.workspace, members.map((member) => member.user));
    return {
      address: record.address, name: record.name, provider: record.provider, createdAt: record.createdAt,
      members: members.map((member) => ({ user: member.user, name: names.get(member.user) ?? member.user, read: member.read, sendAs: member.sendAs, manage: member.manage })),
    };
  }
  async function isMember(workspace: string, user: string) {
    return !deps.people || (await deps.people(workspace, [user])).some((person) => person.id === user);
  }
  function administrator(context: ExecutionContext, what: string) {
    if (!isAdministrator(context)) throw new WorkspaceError("forbidden", `Only the organization's administrators ${what}.`);
  }

  const writingAvailable = async (context: ExecutionContext): Promise<Availability> => deps.models
    ? deps.models.available(MAIL_WRITING_USE, context)
    : { state: "not_configured", reason: "Install AI models and enable writing in Mail." };
  return {
    status,
    writingAvailable,
    async suggestDraft(context: ExecutionContext, input: MailWritingInput, signal?: AbortSignal) {
      const proofread = "body" in input;
      const capability = proofread ? "mail.draft.proofread" : "mail.draft.suggest";
      const authorize = async () => {
        const admission = await deps.registry?.check(capability, input, context);
        if (!admission || admission.refusal) throw new WorkspaceError("forbidden", "The permission to request writing for this mailbox changed.");
        await use(context, input.mailbox, "sendAs");
      };
      await authorize();
      const content = proofread ? input.body : input.prompt.trim();
      if (!content.trim()) throw new WorkspaceError("invalid_input", proofread ? "Enter a draft body to proofread." : "Describe the email to write.");
      if (!deps.models) throw new WorkspaceError("not_configured", "Install AI models and enable writing in Mail.");
      const instruction = proofread
        ? "Proofread the email supplied as data in the user message. Correct spelling, grammar and punctuation in the original language. Preserve meaning, facts, tone, paragraph breaks and signature. Put the complete corrected body in the text field, including unchanged passages. If there are no mistakes, return the original body."
        : "Write only the plain-text body of a new email in the writer's language, following their instructions. Leave out addresses, subject and signature.";
      const output = proofread ? { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string" } } } : undefined;
      const answer = await deps.models.generate({ use: MAIL_WRITING_USE, authorize, signal, ...(output && { output }), messages: [
        { role: "system", content: instruction }, { role: "user", content },
      ] }, context).finally(authorize);
      const result = answer.output;
      const text = proofread ? (result && typeof result === "object" && "text" in result ? result.text : undefined) : answer.text.trim();
      if (typeof text !== "string" || !text.trim() || answer.finish !== "stop" || answer.toolCalls.length) throw new WorkspaceError("unavailable", "The model did not return a complete email. Try again.");
      return { text, notices: answer.notices ?? [], ...(proofread && { changes: proofreadingChanges(content, text, context.localization?.uiLocale) }) };
    },

    async overview(context: ExecutionContext): Promise<MailOverview> {
      const current = await status(context);
      const address = current.mode === "off" ? undefined : await settings.address(context.workspace);
      const overview: MailOverview = { ...current, ...(address ? { address } : {}), domains: [], accounts: 0, testMailboxes: [], testCommand: MAIL_TEST_COMMAND };
      if (deps.accounts) {
        // E3: what people connect themselves, and what the organization set for it; never a credential.
        const connected = await deps.accounts.everyone(context.workspace);
        const named = await namesOf(context.workspace, connected.map((binding) => binding.user));
        overview.connected = {
          redirectUri: deps.accounts.redirectUri(),
          providers: await Promise.all((current.connect ?? []).map(async (option) => ({
            ...option, ...(option.provider === "imap" ? {} : { application: Boolean(await settings.application(context.workspace, option.provider)) }),
          }))),
          imapServers: await settings.imapServers(context.workspace),
          accounts: connected.map((binding) => ({ user: binding.user, name: named.get(binding.user) ?? binding.user, address: binding.address, provider: binding.provider as "gmail" | "microsoft" | "imap", state: binding.state })),
        };
      }
      if (!current.ready) return overview;
      const client = await provider.client(context.workspace);
      const [domains, accounts] = await Promise.all([client.domains(), client.accounts()]);
      overview.domains = domains.map((domain) => domain.name).sort();
      overview.accounts = accounts.length;
      if (current.mode === "test") overview.testMailboxes = await testMailboxes(client);
      const bindings = (await repository.bindings(context.workspace)).filter((binding) => binding.provider === "stalwart");
      const senders = bindings.filter(row => row.kind === "organization-sender");
      const personal = bindings.filter(row => row.kind !== "organization-sender");
      const names = await namesOf(context.workspace, personal.map(binding => binding.user));
      const services = senders.length ? await deps.serviceAccounts?.people(context.workspace, [...new Set(senders.map(row => row.user))]) ?? [] : [];
      overview.serviceSenders = senders.map(row => ({ serviceAccount: row.user, name: services.find(person => person.id === row.user)?.name ?? row.user, address: row.address }));
      overview.bindings = personal.map((binding) => ({ user: binding.user, name: names.get(binding.user) ?? binding.user, address: binding.address, ...(binding.retained && { retained: true as const }) }));
      return overview;
    },

    mailboxes,
    use,

    /** Finds mail in a folder or the whole mailbox, by any conditions together, on the provider's server (MAIL-027). */
    async search(context: ExecutionContext, input: Omit<MailSearch, "limit"> & { mailbox: string; limit?: number }) {
      const { mailbox, access } = await use(context, input.mailbox);
      const unavailable = (mailbox.conditions ?? []).filter((state) => !state.available && input[state.condition] !== undefined && input[state.condition] !== "");
      if (unavailable.length) throw new WorkspaceError("unsupported", unavailable.map((state) => `${state.condition}: ${state.reason}`).join(" "));
      if (input.after !== undefined && input.before !== undefined && input.after >= input.before) throw new WorkspaceError("invalid_input", "after comes before before.");
      if (input.label && !providerFor(mailbox.provider).abilities.labels) throw new WorkspaceError("unsupported", `${mailbox.address}: ${reasonOf(mailbox.provider, "labels")}`);
      const { mailbox: _mailbox, ...query } = input;
      // The inbox unless another folder is named, for every provider alike.
      return { mailbox: mailbox.address, ...await providerFor(mailbox.provider).search(context.workspace, access, { ...query, folder: query.folder ?? "inbox", limit: Math.min(Math.max(input.limit ?? 50, 1), 100) }) };
    },

    /** A conversation of a mailbox, oldest first. */
    async thread(context: ExecutionContext, input: { mailbox: string; message: string }) {
      const { mailbox, access } = await use(context, input.mailbox);
      const thread = await providerFor(mailbox.provider).thread(context.workspace, access, input.message);
      if (!thread) throw new WorkspaceError("not_found", `The mailbox ${mailbox.address} has no message ${input.message}.`);
      const messages = [];
      for (const message of thread.messages) messages.push(await shownMessage(context, message));
      return { mailbox: mailbox.address, ...thread, messages };
    },

    async mark(context: ExecutionContext, input: { mailbox: string; messages: string[]; seen: boolean }) {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const messages = [...new Set(input.messages)];
      await providerFor(mailbox.provider).mark(context.workspace, access, messages, input.seen);
      await deps.events?.publish(context, "mail.message.marked", { mailbox: mailbox.address, messages, seen: input.seen }, { subject: mailbox.address });
      return { mailbox: mailbox.address, messages, seen: input.seen };
    },

    async star(context: ExecutionContext, input: { mailbox: string; message: string; starred: boolean }) {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const scope: string[] = [mailbox.provider];
      if (mailbox.provider === "imap") {
        const binding = (await repository.bindings(context.workspace, access.owner)).find(row => row.address === mailbox.address && row.provider === "imap");
        if (!binding?.server) throw new WorkspaceError("not_found", "The connected IMAP account is no longer available.");
        scope.push(binding.server.imap.host, String(binding.server.imap.port), binding.server.user);
      }
      const star = able(mailbox, "stars", "star");
      return setMessageStar(context, scope, { ...input, mailbox: mailbox.address }, async change => {
        const checked = await use(context, input.mailbox, "modify");
        if (checked.mailbox.provider !== mailbox.provider) throw new WorkspaceError("conflict", "The mailbox provider changed. Reload this mailbox.");
        await star(context.workspace, checked.access, input.message, change);
      });
    },

    /** A file of a message, checked against the message each time it is read (MAIL-061). */
    async attachment(context: ExecutionContext, input: { mailbox: string; message: string; attachment: string; part?: string }) {
      const { file, bytes } = await fileOf(context, input);
      if (input.part !== undefined) {
        // E4: a file of an attached message, read from it under the outer message's authorization (MAIL-040, MAIL-061).
        const inner = (await readAttached(file, bytes)).attachments.find((entry) => entry.part === input.part);
        if (!inner) throw new WorkspaceError("not_found", `The attached message has no part ${input.part}.`);
        return { blobId: file.blobId, part: inner.part, name: inner.name, type: inner.type, size: inner.bytes.byteLength, content: Buffer.from(inner.bytes).toString("base64") };
      }
      return { ...file, size: bytes.byteLength, content: Buffer.from(bytes).toString("base64") };
    },

    /** E4: a message as it is, an .eml file (MAIL-040), read with the caller's right to read its mailbox. */
    async original(context: ExecutionContext, input: { mailbox: string; message: string }) {
      const { mailbox, access } = await use(context, input.mailbox);
      const eml = await emlOf(context, mailbox, access, input.message);
      return { mailbox: mailbox.address, name: eml.name, type: eml.type, size: eml.bytes.byteLength, content: Buffer.from(eml.bytes).toString("base64") };
    },

    /**
     * E4: an attached message opened in place (MAIL-040): its headers, text, HTML cleaned as any message's with its
     * inline pictures given in place, and its own files. An .eml or an Outlook .msg alike; the .msg itself is still
     * passed on as it is.
     */
    async preview(context: ExecutionContext, input: { mailbox: string; message: string; attachment: string }): Promise<MailPreview & { mailbox: string }> {
      const { mailbox, file, bytes } = await fileOf(context, input);
      const parsed = await readAttached(file, bytes);
      const cleaned = parsed.html && parsed.html.length <= HTML_LIMIT ? cleanHtml(parsed.html) : undefined;
      const pictures: Record<string, string> = {};
      for (const cid of cleaned?.inline ?? []) {
        const part = parsed.attachments.find((entry) => entry.cid === cid && entry.type.startsWith("image/"));
        if (part && part.bytes.byteLength <= 5 * 1024 * 1024) pictures[cid] = `data:${part.type};base64,${Buffer.from(part.bytes).toString("base64")}`;
      }
      const shownInline = new Set(Object.keys(pictures));
      return {
        mailbox: mailbox.address, from: parsed.from, to: parsed.to, cc: parsed.cc, subject: parsed.subject, ...(parsed.date !== undefined ? { date: parsed.date } : {}), text: parsed.text,
        ...(cleaned?.html ? { html: fillPictures(cleaned.html, { cid: pictures }) } : {}), remote: cleaned?.remote.length ?? 0,
        attachments: parsed.attachments.filter((entry) => !(entry.cid && shownInline.has(entry.cid))).map((entry) => ({ part: entry.part, name: entry.name, type: entry.type, size: entry.bytes.byteLength })),
      };
    },

    /**
     * E4: the remote pictures of a message, or of a message attached to it, fetched by the workspace for a reader who
     * asked (MAIL-060, MAT-10): only those its HTML names, in their order, as data the page puts in place.
     */
    async remote(context: ExecutionContext, input: { mailbox: string; message: string; attachment?: string }) {
      let raw: string | undefined;
      let address: string;
      if (input.attachment) {
        const { mailbox, file, bytes } = await fileOf(context, { ...input, attachment: input.attachment });
        raw = (await readAttached(file, bytes)).html;
        address = mailbox.address;
      } else {
        const { mailbox, access } = await use(context, input.mailbox);
        raw = (await original(context, mailbox, access, input.message)).html;
        address = mailbox.address;
      }
      const pictures = raw && raw.length <= HTML_LIMIT ? cleanHtml(raw).remote.slice(0, REMOTE_PICTURES) : [];
      return { mailbox: address, images: await fetchPictures(pictures) };
    },

    /**
     * E4: what became of each recipient of a message sent from a mailbox the caller may read (MAIL-030): theirs, or a
     * shared one's sent mail. Where the provider says nothing, or the workspace kept no record, it says so and why.
     */
    async delivery(context: ExecutionContext, input: { mailbox: string; message: string }) {
      const { mailbox, access } = await use(context, input.mailbox);
      const message = await original(context, mailbox, access, input.message);
      const unavailable = (reason: string) => ({ mailbox: mailbox.address, ...(message.messageId ? { messageId: message.messageId } : {}), available: false, reason, recipients: [] as DeliveryRecord[] });
      const why = mailbox.abilities?.find((entry) => entry.ability === "deliveryStatus" && !entry.available)?.reason;
      if (why) return unavailable(why);
      const send = message.messageId ? await repository.sendByMessageId(context.workspace, mailbox.address, message.messageId) : undefined;
      const records = send ? await refreshed(context, send) : [];
      if (!send || !records.length) return unavailable("The workspace has no delivery record of this message: it was not sent through the workspace, or it is older than the organization keeps delivery records.");
      const { mailbox: _mailbox, ...delivery } = deliveryOf(send, records);
      return { mailbox: mailbox.address, ...delivery };
    },

    /**
     * E4: for administrators, the organization's sent mail with each recipient's delivery (MAIL-030), by sender,
     * recipient, time or Message-ID together, newest first. Asks the mail server again for those still under way.
     */
    async deliverySearch(context: ExecutionContext, input: Omit<MailDeliverySearch, "limit" | "mailboxes"> & { limit?: number }) {
      administrator(context, "search the organization's delivery records");
      await prune(context.workspace);
      const sends = await repository.searchDeliveries(context.workspace, {
        ...(input.from?.trim() ? { from: input.from.trim().toLowerCase() } : {}), ...(input.recipient?.trim() ? { recipient: input.recipient.trim().toLowerCase() } : {}),
        ...(input.messageId?.trim() ? { messageId: input.messageId.trim().replace(/^<|>$/g, "") } : {}),
        ...(input.after !== undefined ? { after: input.after } : {}), ...(input.before !== undefined ? { before: input.before } : {}),
        limit: Math.min(Math.max(input.limit ?? 50, 1), 200),
      });
      const found: MailDelivery[] = [];
      for (const [index, send] of sends.entries()) found.push(deliveryOf(send, index < REFRESHED ? await refreshed(context, send) : await repository.deliveries(send.workspace, send.id)));
      return { sends: found, keptDays: await settings.deliveryDays(context.workspace) };
    },

    /**
     * E4: whether each recipient may open a file the caller puts in a message as a card (MAIL-050), before it is sent:
     * a person of the organization with a mailbox here who may or may not, an address in the organization's domains
     * the workspace cannot tell, or one outside it. Says whether the caller may share the file to let them in.
     */
    async cardCheck(context: ExecutionContext, input: { mailbox: string; file: string; recipients: string[] }): Promise<MailCardCheck & { mailbox: string }> {
      const { mailbox } = await use(context, input.mailbox, "sendAs");
      if (!deps.documents) throw new WorkspaceError("not_configured", "This server has no Drive to check sharing with.");
      const documents = deps.documents;
      const caller = callerOf(context);
      const file = await documents.find(caller, input.file);
      if (!file) throw new WorkspaceError("not_found", "You cannot open that file, so it cannot go into a message as a card.");
      const recipients = addresses(input.recipients, "recipients");
      const bindings = (await repository.bindings(context.workspace)).filter((binding) => binding.state === "active");
      const domains = new Set(bindings.map((binding) => domainOf(binding.address)));
      if (await settings.mode(context.workspace) !== "off") {
        for (const domain of await provider.client(context.workspace).then((client) => client.domains()).catch(() => [])) domains.add(domain.name);
      }
      const answer: MailCardCheck["recipients"] = [];
      for (const address of recipients) {
        const users = [...new Set(bindings.filter((binding) => binding.address === address).map((binding) => binding.user))];
        if (users.length) {
          let open: string | undefined;
          for (const user of users) if (!open && await documents.allowed({ workspace: context.workspace, user }, file.id, "read")) open = user;
          answer.push(open ? { address, access: "open", user: open } : { address, access: "no_access", user: users[0] });
        } else answer.push({ address, access: domains.has(domainOf(address)) ? "unknown" : "outside" });
      }
      return { mailbox: mailbox.address, file: file.id, name: file.name, share: await documents.allowed(caller, file.id, "share"), recipients: answer };
    },

    async send(context: ExecutionContext, input: SendInput): Promise<SendOutcome> {
      if (context.actor.kind === "service" && !confirmedActOf(context)) throw new WorkspaceError("forbidden", "A current human approval is required to send organization mail.");
      const target = await newSender(context, input);
      // A message written in a draft that went already answers its first outcome: its draft is gone by now.
      const again = input.draft ? await sentAlready(context, input.send) : undefined;
      if (again) return again;
      return deliver(context, "mail.message.send", "new", target, input, await composedNew(context, target, input));
    },

    /** Answers a message: its sender, or with `all` everyone on it but the mailbox itself, quoting it. */
    async reply(context: ExecutionContext, input: ReplyInput): Promise<SendOutcome> {
      const target = await use(context, input.mailbox, "sendAs");
      // A message written in a draft that went already answers its first outcome: its draft is gone by now.
      const again = input.draft ? await sentAlready(context, input.send) : undefined;
      if (again) return again;
      return deliver(context, "mail.message.reply", "reply", target, input, await composedReply(context, target, input));
    },

    /** Forwards a message with its files to others, under what the caller writes. */
    async forward(context: ExecutionContext, input: ForwardInput): Promise<SendOutcome> {
      const target = await use(context, input.mailbox, "sendAs");
      // A message written in a draft that went already answers its first outcome: its draft is gone by now.
      const again = input.draft ? await sentAlready(context, input.send) : undefined;
      if (again) return again;
      return deliver(context, "mail.message.forward", "forward", target, input, await composedForward(context, target, input));
    },

    /**
     * What a send would send now, without sending it: the sender, every recipient, the subject, the text and the
     * files, as the capability's confirmation shows and binds them (AGP-031). A draft is read as it is at this moment.
     */
    async outgoing(context: ExecutionContext, capability: "mail.message.send" | "mail.message.reply" | "mail.message.forward" | "mail.draft.send", input: Record<string, unknown>) {
      const target: Target = capability === "mail.message.send" ? await newSender(context, input as unknown as SendInput) : await use(context, String(input.mailbox), "sendAs");
      const message = capability === "mail.message.send" ? await composedNew(context, target, input as unknown as SendInput)
        : capability === "mail.message.reply" ? await composedReply(context, target, input as unknown as ReplyInput)
          : capability === "mail.message.forward" ? await composedForward(context, target, input as unknown as ForwardInput)
            : (await composedDraft(context, target, String(input.draft))).message;
      return { from: target.mailbox.address, message, senderGrant: target.senderGrant };
    },

    // --- E2: drafts kept at the provider (MAIL-023) ---------------------------------------------------------------


    /**
     * Writes a draft into the mailbox's Drafts, a new one or in place of `draft`, which goes. Recipients not yet whole
     * addresses are left out of it; files given are added, and of the draft's own those `keep` names stay (all when
     * it names none). `reply` names the message a new draft answers, whose conversation it then keeps.
     */
    async draftSave(context: ExecutionContext, input: DraftInput): Promise<{ mailbox: string; draft: MailDraft }> {
      const { mailbox, access } = await use(context, input.mailbox, "sendAs");
      const save = able(mailbox, "drafts", "saveDraft");
      const before = input.draft ? await draftOf(context, mailbox, access, input.draft) : undefined;
      let to = valid(input.to);
      let subject = input.subject?.trim() ?? "";
      let inReplyTo = before?.inReplyTo;
      let references = before?.references;
      if (!before && input.reply) {
        const answered = await original(context, mailbox, mailbox.rights.read ? access : (await use(context, input.mailbox, "read")).access, input.reply);
        if (input.to === undefined) to = valid(replyRecipients(answered, mailbox.address));
        if (input.subject === undefined) subject = prefixed("Re", answered.subject);
        if (answered.messageId) { inReplyTo = answered.messageId; references = [...answered.references, answered.messageId]; }
      }
      const kept = (before?.attachments ?? []).filter((file) => !input.keep || input.keep.includes(file.blobId));
      const added = files(input.attachments);
      checkSize([...kept, ...added]);
      const from = mailbox.address;
      const fields = { from, to, cc: valid(input.cc), bcc: valid(input.bcc), subject, text: input.text ?? "" };
      const messageId = `${randomUUID()}@${domainOf(from)}`;
      const saved = await save(context.workspace, access, { ...fields, messageId, ...(inReplyTo ? { inReplyTo } : {}), ...(references?.length ? { references } : {}), attachments: [...kept, ...added] }, before?.id);
      await deps.events?.publish(context, "mail.draft.changed", { mailbox: from, draft: saved.id, state: "saved", ...(before ? { replaces: before.id } : {}) }, { subject: from });
      return { mailbox: from, draft: { id: saved.id, ...fields, attachments: saved.attachments, ...(inReplyTo ? { inReplyTo } : {}), ...(references?.length ? { references } : {}), savedAt: now() } };
    },

    /** A draft as it is opened again to go on writing it. */
    async draftGet(context: ExecutionContext, input: { mailbox: string; draft: string }): Promise<{ mailbox: string; draft: MailDraft }> {
      const { mailbox, access } = await use(context, input.mailbox, "sendAs");
      able(mailbox, "drafts", "saveDraft");
      return { mailbox: mailbox.address, draft: await draftOf(context, mailbox, access, input.draft) };
    },

    /** Sends a draft as it is, once (MAIL-021), and it leaves the Drafts. A reply draft keeps its conversation. */
    async draftSend(context: ExecutionContext, input: { mailbox: string; draft: string; send?: string }): Promise<SendOutcome> {
      const target = await use(context, input.mailbox, "sendAs");
      able(target.mailbox, "drafts", "discardDraft");
      const again = await sentAlready(context, input.send);
      if (again) return again;
      const { draft, message } = await composedDraft(context, target, input.draft);
      return deliver(context, "mail.draft.send", draft.inReplyTo ? "reply" : "new", target, { mailbox: input.mailbox, ...(input.send ? { send: input.send } : {}), draft: draft.id }, message);
    },

    async draftDiscard(context: ExecutionContext, input: { mailbox: string; draft: string }) {
      const { mailbox, access } = await use(context, input.mailbox, "sendAs");
      await able(mailbox, "drafts", "discardDraft")(context.workspace, access, input.draft);
      await deps.events?.publish(context, "mail.draft.changed", { mailbox: mailbox.address, draft: input.draft, state: "discarded" }, { subject: mailbox.address });
      return { mailbox: mailbox.address, draft: input.draft, discarded: true };
    },

    // --- E2: folders, labels, archive and the Trash ------------------------------------------------------------

    async vacationGet(context: ExecutionContext, mailbox: string) {
      const address = mailbox.trim().toLowerCase();
      await ownStalwartMailbox(context, address);
      const client = await provider.client(context.workspace);
      const reply = await (await client.vacation(address)).get();
      await ownStalwartMailbox(context, address);
      return reply;
    },
    async vacationUpdate(context: ExecutionContext, input: VacationUpdate) {
      const address = input.mailbox.trim().toLowerCase();
      const authorize = () => ownStalwartMailbox(context, address);
      await authorize();
      const client = await provider.client(context.workspace);
      const reply = await (await client.vacation(address)).update(input, authorize);
      await deps.events?.publish(context, vacationChanged.type, { mailbox: address, enabled: input.enabled }, { subject: address });
      await authorize();
      return reply;
    },
    async signatureGet(context: ExecutionContext, mailbox: string) {
      const address = mailbox.trim().toLowerCase();
      const authorize = () => ownStalwartMailbox(context, address);
      await authorize();
      const client = await provider.client(context.workspace);
      const signature = await (await client.signature(address)).get();
      await authorize();
      return signature;
    },
    async signatureUpdate(context: ExecutionContext, input: SignatureUpdate) {
      const address = input.mailbox.trim().toLowerCase();
      const authorize = () => ownStalwartMailbox(context, address);
      await authorize();
      const client = await provider.client(context.workspace);
      const signature = await (await client.signature(address)).set(input.expectedState, input.text, authorize);
      await deps.events?.publish(context, signatureChanged.type, { mailbox: address }, { subject: address });
      await authorize();
      return signature;
    },
    /** Each folder and label with how many messages it holds and how many are unread, as Gmail's navigation shows them. */
    async folders(context: ExecutionContext, input: { mailbox: string }): Promise<MailFolderList & { mailbox: string }> {
      const { mailbox, access } = await use(context, input.mailbox);
      const found = providerFor(mailbox.provider);
      if (!found.folders || (!found.abilities.counts && !found.abilities.labels)) throw new WorkspaceError("unsupported", `${mailbox.address}: ${reasonOf(mailbox.provider, "counts")}`);
      return { mailbox: mailbox.address, ...await found.folders(context.workspace, access) };
    },

    async labelCreate(context: ExecutionContext, input: { mailbox: string; name: string }): Promise<{ mailbox: string; label: MailLabel }> {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const name = labelName(input.name);
      const label = await able(mailbox, "labels", "createLabel")(context.workspace, access, name);
      await deps.events?.publish(context, "mail.label.changed", { mailbox: mailbox.address, label: label.id, name: label.name, state: "created" }, { subject: mailbox.address });
      return { mailbox: mailbox.address, label };
    },

    async labelRename(context: ExecutionContext, input: { mailbox: string; label: string; name: string }): Promise<{ mailbox: string; label: MailLabel }> {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const label = await able(mailbox, "labels", "renameLabel")(context.workspace, access, input.label, labelName(input.name));
      await deps.events?.publish(context, "mail.label.changed", { mailbox: mailbox.address, label: label.id, name: label.name, state: "renamed" }, { subject: mailbox.address });
      return { mailbox: mailbox.address, label };
    },

    async labelDelete(context: ExecutionContext, input: { mailbox: string; label: string }) {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      await able(mailbox, "labels", "deleteLabel")(context.workspace, access, input.label);
      await deps.events?.publish(context, "mail.label.changed", { mailbox: mailbox.address, label: input.label, state: "deleted" }, { subject: mailbox.address });
      return { mailbox: mailbox.address, label: input.label, deleted: true };
    },

    /** Puts labels on messages and takes them off, in one step. */
    async label(context: ExecutionContext, input: { mailbox: string; messages: string[]; add?: string[]; remove?: string[] }) {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const add = [...new Set(input.add ?? [])];
      const remove = [...new Set(input.remove ?? [])].filter((id) => !add.includes(id));
      if (!add.length && !remove.length) throw new WorkspaceError("invalid_input", "Name a label to put on (add) or to take off (remove).");
      const messages = [...new Set(input.messages)];
      await able(mailbox, "labels", "label")(context.workspace, access, messages, add, remove);
      await deps.events?.publish(context, "mail.message.labeled", { mailbox: mailbox.address, messages, add, remove }, { subject: mailbox.address });
      return { mailbox: mailbox.address, messages, add, remove };
    },

    /** Archives messages, moves them to the Trash, or back to the inbox (Gmail's Archive, Delete and Move to Inbox). */
    async move(context: ExecutionContext, input: { mailbox: string; messages: string[]; to: MailMove }) {
      const { mailbox, access } = await use(context, input.mailbox, "modify");
      const messages = [...new Set(input.messages)];
      const ability = input.to === "inbox" ? (mailbox.abilities?.find(entry => entry.ability === "archive")?.available ? "archive" : "trash") : input.to;
      await able(mailbox, ability, "move")(context.workspace, access, messages, input.to);
      await deps.events?.publish(context, "mail.message.moved", { mailbox: mailbox.address, messages, to: input.to }, { subject: mailbox.address });
      return { mailbox: mailbox.address, messages, to: input.to };
    },

    /**
     * Keeps an inbox watched for new mail for the next five minutes, looking at it now and then every so often; new
     * mail is published as mail.message.arrived, which the live channel brings to an open Web Mail.
     */
    async watch(context: ExecutionContext, input: { mailbox: string }) {
      const { mailbox } = await use(context, input.mailbox);
      const key = `${context.workspace}\n${mailbox.address}${mailbox.provider === "imap" ? "\n" + context.actor.id : ""}`;
      const until = now() + WATCH_MS;
      const watch = watches.get(key);
      if (watch) {
        if (watch.context.actor.id !== context.actor.id) {
          // A shared mailbox's JMAP stream uses the current reader's delegated login.
          watch.push?.abort();
          watch.push = undefined;
          watch.listening = false;
          watch.unsupported = false;
        }
        Object.assign(watch, { context, until });
      } else {
        const made: Watch = { context, address: mailbox.address, until, newest: 0, busy: false };
        made.timer = setInterval(() => {
          if (now() >= made.until) return unwatch(key);
          if (made.reconnectAt && now() >= made.reconnectAt) made.push?.abort();
          if (!made.listening) void look(key);
        }, LOOK_MS);
        made.timer.unref?.();
        watches.set(key, made);
      }
      await look(key);
      return { mailbox: mailbox.address, until, every: Math.round(LOOK_MS / 1000) };
    },
    /** Stops every watch, as the server goes away. */
    stopWatching() { for (const key of [...watches.keys()]) unwatch(key); },

    /** The shared mailboxes the caller manages: every one for administrators. */
    async sharedList(context: ExecutionContext): Promise<SharedMailbox[]> {
      const records = await repository.sharedMailboxes(context.workspace);
      const mine = new Set((await repository.memberships(context.workspace, context.actor.id)).filter((member) => member.manage).map((member) => member.address));
      const list: SharedMailbox[] = [];
      for (const record of records) if (isAdministrator(context) || mine.has(record.address)) list.push(await shown(context, record.address));
      return list;
    },

    /** Makes a shared mailbox at the provider and in the workspace (MAIL-024). For administrators. */
    async sharedCreate(context: ExecutionContext, input: { address: string; name?: string }): Promise<SharedMailbox> {
      administrator(context, "make shared mailboxes");
      await configured(context);
      const address = input.address.trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
      if (await repository.sharedMailbox(context.workspace, address)) throw new WorkspaceError("conflict", `The organization has the shared mailbox ${address} already.`);
      if ((await repository.bindings(context.workspace)).some((binding) => binding.address === address)) throw new WorkspaceError("conflict", `${address} is a person's mailbox.`);
      const name = input.name?.trim() || address.slice(0, address.indexOf("@"));
      await provider.createShared(context.workspace, address, name);
      if (!await repository.addSharedMailbox({ workspace: context.workspace, address, name, provider: "stalwart", createdBy: context.actor.id, createdAt: now() })) {
        throw new WorkspaceError("conflict", `The organization has the shared mailbox ${address} already.`);
      }
      await deps.events?.publish(context, "mail.shared.created", { address, name }, { subject: address });
      return shown(context, address);
    },

    /**
     * Sets what a member may do in a shared mailbox: read, send as it, manage its members; all three false takes them
     * away (MAIL-024). The provider is brought in line: a member who may read or send is in its group, through their
     * own mailbox there.
     */
    async sharedMemberSet(context: ExecutionContext, input: { mailbox: string; user: string; read: boolean; sendAs: boolean; manage: boolean }): Promise<SharedMailbox> {
      const record = await managed(context, input.mailbox);
      const members = await repository.members(context.workspace, record.address);
      const before = members.find((member) => member.user === input.user);
      const gone = !input.read && !input.sendAs && !input.manage;
      if (!gone && !before && !await isMember(context.workspace, input.user)) throw new WorkspaceError("invalid_input", `${input.user} is not a member of the organization.`);
      const via = await viaOf(context.workspace, input.user);
      const reaches = input.read || input.sendAs;
      if (reaches && !via) throw new WorkspaceError("precondition_failed", `${input.user} has no mailbox of their own on the organization's mail server, through which a shared one is reached. An administrator gives them one first (mail.admin.binding.set).`, { hintCapabilities: ["mail.admin.binding.set"] });
      if (via) {
        // Another member reaching it through the same mailbox keeps the provider's membership.
        const others = await Promise.all(members.filter((member) => member.user !== input.user && (member.read || member.sendAs)).map((member) => viaOf(context.workspace, member.user)));
        if (reaches || !others.includes(via)) await provider.setSharedMember(context.workspace, record.address, via, reaches);
      }
      if (gone) await repository.removeMember(context.workspace, record.address, input.user);
      else await repository.putMember({ workspace: context.workspace, address: record.address, user: input.user, read: input.read, sendAs: input.sendAs, manage: input.manage, updatedAt: now() });
      await deps.events?.publish(context, "mail.shared.member.changed", { address: record.address, user: input.user, read: input.read, sendAs: input.sendAs, manage: input.manage }, { subject: record.address });
      return shown(context, record.address);
    },

    /** Removes a shared mailbox from the workspace: its members lose it at once; its mail stays on the mail server. */
    async sharedRemove(context: ExecutionContext, input: { mailbox: string }) {
      administrator(context, "remove shared mailboxes");
      const address = input.mailbox.trim().toLowerCase();
      if (!await repository.sharedMailbox(context.workspace, address)) throw new WorkspaceError("not_found", `There is no shared mailbox ${address}.`);
      await provider.removeShared(context.workspace, address);
      await repository.removeSharedMailbox(context.workspace, address);
      await deps.events?.publish(context, "mail.shared.removed", { address }, { subject: address });
      return { address, removed: true };
    },

    /** Exposes an existing provider grant only after the operator has taken the leaver out of service. */
    async retain(context: ExecutionContext, input: { former: string; successor: string; address: string; via: string }) {
      administrator(context, "retain a leaver's mailbox");
      await configured(context);
      await deps.regions?.check(context, "stalwart");
      const address = input.address.trim().toLowerCase();
      const via = input.via.trim().toLowerCase();
      if (!ADDRESS.test(address) || !ADDRESS.test(via) || address === via || input.former === input.successor) {
        throw new WorkspaceError("invalid_input", "Choose two different people with separate mailboxes.");
      }
      async function requireMembers(committing: boolean) {
        if (!deps.activeMember || await deps.activeMember(context.workspace, input.former, committing) || !await deps.activeMember(context.workspace, input.successor, committing)) {
          throw new WorkspaceError("precondition_failed", "Suspend the leaver in this organization and choose an active successor.");
        }
      }
      await requireMembers(false);
      const checkBindings = (rows: MailBindingRecord[]) => {
        const same = rows.filter(row => row.address === address);
        const prior = same.find(row => row.user === input.successor && row.via === via && row.retained?.former === input.former);
        const readers = rows.filter(row => row.address === via && ownsSettings(row));
        if (readers.length !== 1 || readers[0].user !== input.successor ||
          same.length !== 1 || (!prior && !same.some(row => row.user === input.former && ownsSettings(row)))) {
          throw new WorkspaceError("precondition_failed", "The original personal mailbox and the successor's own mailbox must be bound to the selected people.");
        }
        return prior;
      };
      checkBindings(await repository.bindings(context.workspace));
      const providerAccess = await (await provider.client(context.workspace)).retainedAccess(address, via);
      const result = { former: input.former, successor: input.successor, address, via, account: providerAccess.account, readOnly: true, sessionDrain: "operator" };
      await repository.atomically(async store => {
        await requireMembers(true);
        const prior = checkBindings(await store.bindings(context.workspace));
        if (prior?.retained) {
          if (prior.retained.server !== providerAccess.server || prior.retained.account !== providerAccess.account || prior.retained.readerAccount !== providerAccess.readerAccount) {
            throw new WorkspaceError("conflict", "The mail server or one of the original accounts has changed.");
          }
          return;
        }
        if (!await store.removeBinding(context.workspace, input.former, address)) throw new WorkspaceError("conflict", "The original binding changed during retention.");
        await store.putBinding({ workspace: context.workspace, user: input.successor, address, via, provider: "stalwart", state: "active", kind: "delegated", retained: { ...providerAccess, former: input.former }, createdAt: now() });
        await deps.events?.publish(context, "mail.mailbox.retained", result, { subject: address });
      });
      return result;
    },

    /** Gives a person a mailbox the mail server holds, or takes it away (MAIL-010). For administrators. */
    async bind(context: ExecutionContext, input: { user: string; address: string; bound: boolean }) {
      administrator(context, "give people mailboxes");
      await configured(context);
      const address = input.address.trim().toLowerCase();
      if (input.bound) {
        if (!await isMember(context.workspace, input.user)) throw new WorkspaceError("invalid_input", `${input.user} is not a member of the organization.`);
        if (!await provider.hasMailbox(context.workspace, address)) throw new WorkspaceError("not_found", `The mail server has no mailbox ${address}. Its accounts are counted in Admin › Apps › Mail.`);
      }
      await repository.atomically(async store => {
        const rows = await store.bindings(context.workspace);
        if (input.bound) {
          if (rows.some(row => row.address === address && row.kind === "organization-sender")) throw new WorkspaceError("conflict", "Remove the organization sending grant before assigning this mailbox to a person.");
          if (rows.some(row => row.retained && (row.address === address || (row.via === address && row.user !== input.user)))) {
            throw new WorkspaceError("conflict", "This address is part of a retained mailbox grant.");
          }
          if (rows.some(row => row.user === input.user && row.address === address && row.provider !== "stalwart")) {
            throw new WorkspaceError("conflict", `${input.user} connected ${address} at another provider themselves.`);
          }
          await store.putBinding({ workspace: context.workspace, user: input.user, address, provider: "stalwart", state: "active", createdAt: now() });
        } else if (!rows.some(row => row.user === input.user && row.address === address && row.provider === "stalwart" && row.kind !== "organization-sender") || !await store.removeBinding(context.workspace, input.user, address)) {
          throw new WorkspaceError("not_found", `${input.user} does not have ${address}.`);
        }
        await deps.events?.publish(context, "mail.binding.changed", { user: input.user, address, bound: input.bound }, { subject: address });
      });
      return { user: input.user, address, bound: input.bound };
    },

    async bindSender(context: ExecutionContext, input: { serviceAccount: string; address: string; bound: boolean }) {
      if (context.actor.kind !== "person" || context.actor.agent || context.delegation || context.taskId || context.flowStep || !administers(context.role))
        throw new WorkspaceError("forbidden", "A signed-in organization administrator must assign or revoke a sending address.");
      const address = input.address.trim().toLowerCase();
      async function writableAccount() {
        const account = await deps.serviceAccounts?.of(input.serviceAccount);
        if (!account?.active || account.workspace !== context.workspace || !account.scopes?.includes("write"))
          throw new WorkspaceError("invalid_input", "Choose an active service account of this organization with permission to write.");
      }
      if (input.bound) {
        await writableAccount();
        await configured(context);
        if (!await provider.hasMailbox(context.workspace, address)) throw new WorkspaceError("not_found", "Choose an existing dedicated account on the organization's mail server.");
      }
      await repository.atomically(async store => {
        const checkCurrent = async () => {
          const membership = (await deps.memberships?.of(context.actor.id))?.find(org => org.id === context.workspace);
          if (!membership || !administers(membership.role)) throw new WorkspaceError("forbidden", "A current organization administrator must assign or revoke a sending address.");
          if (input.bound) await writableAccount();
        };
        if (deps.memberships?.withTransactionReads) await deps.memberships.withTransactionReads(checkCurrent);
        else await checkCurrent();
        const rows = await store.bindings(context.workspace);
        const own = rows.some(row => row.address === address && row.kind === "organization-sender" && row.user === input.serviceAccount);
        if (!input.bound && !own) throw new WorkspaceError("not_found", "This service account has no such sending address.");
        if (input.bound && own) return;
        if (input.bound) {
          if (rows.some(row => row.address === address || row.via === address) || await store.sharedMailbox(context.workspace, address))
            throw new WorkspaceError("conflict", "Choose a dedicated mailbox that has no personal, shared or service account binding.");
          await store.putBinding({ workspace: context.workspace, user: input.serviceAccount, address, kind: "organization-sender", senderGrant: randomUUID(), provider: "stalwart", state: "active", createdAt: now() });
        } else await store.removeBinding(context.workspace, input.serviceAccount, address);
        await deps.events?.publish(context, "mail.sender.changed", { ...input, address }, { subject: address });
      });
      return { ...input, address };
    },

    async testConnection(context: ExecutionContext): Promise<MailConnectionTest> {
      const mode = await settings.mode(context.workspace);
      if (mode === "off") throw new WorkspaceError("not_configured", "The organization has no mail server to test. Set one up first: run `open-workspace add mail --test`, or connect an instance below.");
      const checks: MailCheck[] = [];
      const step = async (name: MailCheck["step"], work: () => Promise<string | undefined>) => {
        try {
          const detail = await work();
          checks.push({ step: name, ok: true, ...(detail ? { detail } : {}) });
          return true;
        } catch (error) {
          checks.push({ step: name, ok: false, detail: (error as Error).message });
          return false;
        }
      };
      let client: StalwartClient | undefined;
      const reached = await step("session", async () => {
        client = await provider.client(context.workspace);
        const domains = await client.domains();
        return `${domains.length} ${domains.length === 1 ? "domain" : "domains"}`;
      });
      if (reached && client && mode === "test") {
        const instance = client;
        const [alice, bob] = MAIL_TEST_PEOPLE.map((person) => `${person.local}@${MAIL_TEST_DOMAIN}`);
        const domainsOk = await step("domains", async () => {
          const domains = (await instance.domains()).map((domain) => domain.name);
          if (!domains.includes(MAIL_TEST_DOMAIN)) throw new Error(`The instance does not hold ${MAIL_TEST_DOMAIN}. Run \`${MAIL_TEST_COMMAND}\` again: it keeps what is there.`);
          const outside = domains.filter((domain) => domain !== MAIL_TEST_DOMAIN);
          if (outside.length) throw new Error(`A test instance holds only ${MAIL_TEST_DOMAIN}, and this one also holds ${outside.join(", ")}.`);
          return MAIL_TEST_DOMAIN;
        });
        const messageId = `${randomUUID()}@${MAIL_TEST_DOMAIN}`;
        const sent = domainsOk && await step("send", async () => {
          const outcome = await instance.send(alice, { send: randomUUID(), messageId, from: alice, to: [bob], subject: "Open Workspace: the mail connection works", text: "Alice wrote this to Bob to test the organization's mail server." });
          if (outcome.state !== "submitted") throw new Error(`The instance refused it: ${outcome.recipients.map((recipient) => recipient.reply).filter(Boolean).join("; ")}`);
          return `${alice} → ${bob}`;
        });
        if (sent) {
          await step("receive", async () => {
            const until = Date.now() + ARRIVAL_MS;
            for (;;) {
              if ((await instance.list(bob, 20)).some((email) => email.messageId === messageId)) return `in ${bob}'s inbox`;
              if (Date.now() > until) throw new Error(`The message did not reach ${bob}'s inbox within ${ARRIVAL_MS / 1000} seconds.`);
              await wait(250);
            }
          });
        }
        if (domainsOk) {
          await step("outside", async () => {
            const outcome = await instance.send(alice, { send: randomUUID(), messageId: `${randomUUID()}@${MAIL_TEST_DOMAIN}`, from: alice, to: [OUTSIDE_ADDRESS], subject: "Open Workspace: this must not leave", text: "A test instance refuses mail outside its domain." });
            if (outcome.state !== "refused") throw new Error(`The instance accepted mail to ${OUTSIDE_ADDRESS}: a test instance must refuse every domain but ${MAIL_TEST_DOMAIN}.`);
            return outcome.recipients[0]?.reply ?? "refused";
          });
        }
      }
      const ok = checks.every((check) => check.ok);
      const address = await settings.address(context.workspace);
      await deps.events?.publish(context, "mail.connection.tested", { mode, ok, failed: checks.filter((check) => !check.ok).map((check) => check.step), ...(address ? { address } : {}) });
      return { ok, mode, checks };
    },
  };
}
export type Mail = ReturnType<typeof createMail>;
