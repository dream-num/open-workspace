#!/usr/bin/env node
// A small stand-in for Stalwart (decision 0027), enough for Mail's tests: JMAP's session and core, mail and submission
// methods (RFC 8620, RFC 8621), and the few `x:` management objects of Stalwart 1.x the workspace uses (domains, user
// accounts with a password, network listeners and the RCPT stage's relaying rule). It is not a mail server: messages
// are records in memory, delivered at once to the local recipients, and nothing leaves the process.
//
// JMAP_TEST_CHANGES=1 lets a test change an email's recipients in place after a number of reads (see changeAfterRead).
//
// It is started as Stalwart is: `jmap-server.mjs --config <config.json>`, where the file names a SQLite path that the
// stand-in uses, with `.stand-in.json` added, to keep its state across restarts. With STALWART_RECOVERY_MODE it serves
// on STALWART_RECOVERY_MODE_BIND:STALWART_RECOVERY_MODE_PORT; otherwise on the HTTP listener it was given. As Stalwart
// does, STALWART_RECOVERY_ADMIN=user:secret is an administrator in either mode, and `<account>%<user>` with that secret
// acts as the account (a master login).
//
// Started without --config it keeps its state in memory and listens on 127.0.0.1:$PORT; JMAP_SEED=1 makes the
// demonstration domain with Alice and Bob and turns relaying off, as `openworkspace add mail --test` does.
// The first line it prints is `JMAP stand-in at <address>`.
//
// For Web Mail (E2) it also keeps group accounts, which cannot sign in and which their members see as shared accounts
// in their own session, as Stalwart 1.x does (a user's `memberGroupIds`); searching by the conditions of RFC 8621's
// Email/query; conversations by In-Reply-To and References; reading and marking; blobs uploaded and downloaded;
// Email/copy and Blob/copy between accounts; identities a member makes for a group's address. JMAP_SLOW_SUBMISSION_MS
// holds back the answer to the first request that submits mail by that many milliseconds, after the mail is sent, as
// a submission that times out at the workspace does.
//
// For delivery tracking, originals and HTML (E4) it keeps each submission with its delivery status for
// EmailSubmission/get and /query; a local recipient whose name starts with "defer" (defer@openworkspace.test) is
// refused for now with a temporary failure and stays queued, as a server that is tried again later; a message keeps an
// HTML body and inline pictures given by htmlBody and a part's cid; and each message's whole RFC 5322 form is served
// as its blobId, as Stalwart serves it, written here from the record.
//
// Its queue (E4, MAIL-031) is Stalwart 1.x's `x:QueuedMessage`, read by administrators with /query (by returnPath, to
// or text) and /get: a submission with a recipient not yet delivered leaves an entry with every recipient, as Stalwart
// keeps it until each is done. Its queue says more than the submission: a "defer" recipient was tried twice and
// failed for now, with the next try due; an "expire" recipient, which the submission still shows as waiting, has
// failed for good after its tries ran out. A submission's envelope is kept as it was given, and its MAIL FROM's
// ENVID parameter (RFC 3461) becomes the entry's `envId`, as Stalwart keeps it; without one the entry has none.
// For the workspace's own mail (E1, through K3's outbound port) it takes a body given whole (bodyStructure) with an
// iCalendar part and its method, keeps header fields given one by one (Auto-Submitted) and writes them in the raw
// message, destroys a message once submitted where onSuccessDestroyEmail asks, and keeps DKIM signatures
// (x:DkimSignature) with a public key it makes.
// For drafts, labels, archive and the Trash (E2's second part) each account keeps its own mailboxes: Inbox, Drafts,
// Sent, Deleted Items (role trash) and Junk Mail (role junk) as Stalwart makes them, and those Mailbox/set makes,
// renames and destroys, each with how many messages it holds and how many are unread.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const configAt = args.indexOf("--config");
const configPath = configAt >= 0 ? args[configAt + 1] : args.find((arg) => arg.startsWith("--config="))?.slice("--config=".length);
const statePath = configPath ? `${JSON.parse(readFileSync(configPath, "utf8")).path}.stand-in.json` : undefined;
const recovery = /^(1|true)$/i.test(process.env.STALWART_RECOVERY_MODE ?? "");
const [adminUser, adminVerifier] = (process.env.STALWART_RECOVERY_ADMIN ?? "admin:stand-in-secret").split(":");

/** Everything the stand-in keeps: domains, accounts with their mail, listeners and the relaying rule. */
let state = { next: 1, domains: [], accounts: [], listeners: [], relay: "!is_empty(authenticated_as)" };
if (statePath && existsSync(statePath)) state = JSON.parse(readFileSync(statePath, "utf8"));
const save = () => { if (statePath) writeFileSync(statePath, JSON.stringify(state)); };
const id = (prefix) => `${prefix}${(state.next++).toString(36)}`;

function addDomain(name) {
  const domain = { id: id("d"), name: name.toLowerCase(), enable: true, allowRelaying: false };
  state.domains.push(domain);
  return domain;
}
function addAccount(name, domainId, secret, type = "User", description) {
  const domain = state.domains.find((entry) => entry.id === domainId);
  if (!domain) return undefined;
  const account = {
    id: id("a"), type, name: name.toLowerCase(), domainId, emailAddress: `${name.toLowerCase()}@${domain.name}`, secret, emails: [],
    ...(type === "User" ? { memberGroupIds: {} } : {}), ...(description ? { description } : {}),
  };
  state.accounts.push(account);
  return account;
}
const typeOf = (account) => account.type ?? "User";
state.blobs ??= {};
state.submissions ??= [];
state.queue ??= [];
state.identities ??= [];
state.dkim ??= [];
if (process.env.JMAP_SEED === "1" && !state.domains.length) {
  const domain = addDomain("openworkspace.test");
  addAccount("alice", domain.id, "alice-secret");
  addAccount("bob", domain.id, "bob-secret");
  // More mailboxes a test needs, by name: JMAP_SEED_ACCOUNTS=hedy,grace.
  for (const name of (process.env.JMAP_SEED_ACCOUNTS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)) addAccount(name, domain.id, `${name}-secret`);
  state.relay = "false";
}

const accountByAddress = (address) => {
  const lower = String(address).toLowerCase();
  return state.accounts.find((entry) => entry.emailAddress === lower || (entry.aliases ?? []).includes(lower));
};

function adminPasswordMatches(secret) {
  if (adminVerifier.startsWith("{SHA256}")) return createHash("sha256").update(secret).digest("base64") === adminVerifier.slice(8);
  return secret === adminVerifier;
}

/** Who is calling: the administrator, an account, or nobody. */
function caller(request) {
  const header = request.headers.authorization ?? "";
  if (!header.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  const login = decoded.slice(0, colon);
  const secret = decoded.slice(colon + 1);
  const [as, master] = login.split("%");
  if (master !== undefined) {
    if (master !== adminUser || !adminPasswordMatches(secret)) return undefined;
    const account = accountByAddress(as);
    // A group cannot sign in, not even through the master login: its members reach it from their own sessions.
    return account && typeOf(account) === "User" ? { account } : undefined;
  }
  if (login === adminUser && adminPasswordMatches(secret)) return { admin: true };
  const account = accountByAddress(login);
  return account && typeOf(account) === "User" && account.secret === secret ? { account } : undefined;
}

const MAIL = "urn:ietf:params:jmap:mail";
const VACATION = "urn:ietf:params:jmap:vacationresponse";
const SIEVE = "urn:ietf:params:jmap:sieve";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const STALWART = "urn:stalwart:jmap";

/** The groups an account belongs to. */
const groupsOf = (account) => Object.keys(account.memberGroupIds ?? {}).map((groupId) => state.accounts.find((entry) => entry.id === groupId)).filter(Boolean);

function session(who) {
  const accounts = who.account ? { [who.account.id]: { name: who.account.emailAddress, isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {}, [VACATION]: {}, [SIEVE]: {} } } } : {};
  // A member sees each of its groups as an account shared with it, named by the group's address.
  for (const group of who.account ? groupsOf(who.account) : []) accounts[group.id] = { name: group.emailAddress, isPersonal: false, isReadOnly: false, accountCapabilities: { [MAIL]: {} } };
  return {
    capabilities: { "urn:ietf:params:jmap:core": { maxObjectsInGet: 500 }, [MAIL]: {}, [SUBMISSION]: {}, [STALWART]: {} },
    accounts,
    primaryAccounts: who.account ? { [MAIL]: who.account.id, [SUBMISSION]: who.account.id } : {},
    username: who.account?.emailAddress ?? adminUser,
    // Stalwart names its public address, which a workspace reaching it on another address must not follow.
    apiUrl: "https://mail.stand-in.invalid/jmap/", downloadUrl: "https://mail.stand-in.invalid/jmap/download/{accountId}/{blobId}/{name}?accept={type}",
    uploadUrl: "https://mail.stand-in.invalid/jmap/upload/{accountId}/", eventSourceUrl: "https://mail.stand-in.invalid/jmap/eventsource/",
    state: String(state.next),
  };
}

const MAILBOXES = [{ id: "inbox", name: "Inbox", role: "inbox" }, { id: "drafts", name: "Drafts", role: "drafts" }, { id: "sent", name: "Sent", role: "sent" },
  { id: "trash", name: "Deleted Items", role: "trash" }, { id: "junk", name: "Junk Mail", role: "junk" }];
/** An account's mailboxes: Stalwart's own, and those made since. */
const mailboxesOf = (account) => { account.mailboxes ??= MAILBOXES.map((box) => ({ ...box })); return account.mailboxes; };
const addresses = (list) => (list ?? []).map((entry) => String(entry.email).toLowerCase());
const domainOf = (address) => address.slice(address.lastIndexOf("@") + 1);
const relayAllowed = () => state.relay.trim() !== "false";
const bare = (messageId) => String(messageId).trim().replace(/^<|>$/g, "");

/** The conversation a message joins in an account: the one of a message it answers or refers to, or a new one. */
function threadFor(account, email) {
  const related = new Set([...(email.inReplyTo ?? []), ...(email.references ?? [])].map(bare));
  const earlier = account.emails.find((entry) => (entry.messageId ?? []).some((messageId) => related.has(bare(messageId))));
  return earlier?.threadId ?? id("t");
}
/** Keeps a message in an account, in its conversation. */
function keep(account, email) {
  const kept = { ...email, id: id("m") };
  kept.threadId = threadFor(account, kept);
  account.emails.push(kept);
  return kept;
}

function deliver(from, email, recipients) {
  const status = {};
  // Bcc is not delivered as a header, only as an envelope recipient.
  const { bcc: _bcc, mailboxIds: _mailboxIds, keywords: _keywords, id: _id, threadId: _threadId, ...copy } = email;
  for (const rcpt of recipients) {
    const local = state.domains.some((domain) => domain.name === domainOf(rcpt));
    if (local && /^(defer|expire)/.test(rcpt.split("@")[0])) {
      status[rcpt] = { smtpReply: "451 4.3.0 Mailbox temporarily unavailable, will try again", delivered: "queued", displayed: "unknown" };
      continue;
    }
    if (local) {
      const target = accountByAddress(rcpt);
      if (!target) { status[rcpt] = { smtpReply: "550 5.1.2 Mailbox does not exist.", delivered: "no", displayed: "unknown" }; continue; }
      // The recipient's copy names the same files, which the recipient's account may now read.
      for (const file of copy.attachments ?? []) if (state.blobs[file.blobId] && !state.blobs[file.blobId].accounts.includes(target.id)) state.blobs[file.blobId].accounts.push(target.id);
      keep(target, { ...copy, mailboxIds: { inbox: true }, keywords: {}, receivedAt: new Date().toISOString() });
      status[rcpt] = { smtpReply: "250 2.1.5 Queued", delivered: "yes", displayed: "unknown" };
    } else if (relayAllowed()) {
      status[rcpt] = { smtpReply: "250 2.1.5 Queued", delivered: "queued", displayed: "unknown" };
    } else {
      status[rcpt] = { smtpReply: "550 5.7.1 Relay not allowed.", delivered: "no", displayed: "unknown" };
    }
  }
  return status;
}

/** Keeps a submitted message in the queue while any of its recipients waits, as Stalwart's x:QueuedMessage. */
function queue(returnPath, deliveryStatus, sendAt, envId) {
  if (!Object.values(deliveryStatus).some((status) => status.delivered === "queued")) return;
  const created = Date.parse(sendAt);
  const later = (minutes) => new Date(created + minutes * 60_000).toISOString();
  const recipients = {};
  for (const [rcpt, status] of Object.entries(deliveryStatus)) {
    const [code, enhanced, ...words] = status.smtpReply.split(" ");
    const response = { responseHostname: "localhost", responseCode: Number(code), responseEnhanced: enhanced, responseMessage: words.join(" ") };
    const base = { retryCount: 0, retryDue: later(0), notifyCount: 0, notifyDue: later(240), expires: { "@type": "Ttl", expiresAt: later(5 * 24 * 60) }, queueName: "default", flags: [] };
    const local = rcpt.split("@")[0];
    if (status.delivered === "yes") recipients[rcpt] = { ...base, retryCount: 1, status: { "@type": "Completed", ...response } };
    else if (status.delivered === "no") recipients[rcpt] = { ...base, retryCount: 1, status: { "@type": "PermanentFailure", errorType: "unexpectedResponse", errorCommand: "RCPT TO", ...response } };
    else if (local.startsWith("expire")) {
      recipients[rcpt] = { ...base, retryCount: 6, status: { "@type": "PermanentFailure", errorType: "unexpectedResponse", ...response, responseCode: 550, responseEnhanced: "5.4.7", responseMessage: "Delivery time expired after 6 attempts" } };
    } else if (local.startsWith("defer")) recipients[rcpt] = { ...base, retryCount: 2, retryDue: later(5), status: { "@type": "TemporaryFailure", errorType: "unexpectedResponse", ...response } };
    else recipients[rcpt] = { ...base, retryDue: later(1), status: "Scheduled" };
  }
  state.queue.push({ id: id("q"), createdAt: sendAt, returnPath, envId, recipients, receivedFromIp: "127.0.0.1", receivedViaPort: 443, flags: ["authenticated"], priority: 0, size: 0 });
}
/** x:QueuedMessage/query's conditions the workspace uses: one condition or AllOf them, matched in part as text. */
function queueMatches(entry, filter) {
  if (!filter) return true;
  if (filter.operator === "AND" || filter.operator === "AllOf") return (filter.conditions ?? []).every((condition) => queueMatches(entry, condition));
  const has = (value, wanted) => String(value ?? "").toLowerCase().includes(String(wanted).toLowerCase());
  if (filter.returnPath !== undefined && !has(entry.returnPath, filter.returnPath)) return false;
  if (filter.to !== undefined && !Object.keys(entry.recipients).some((rcpt) => has(rcpt, filter.to))) return false;
  if (filter.text !== undefined && !has(`${entry.returnPath} ${Object.keys(entry.recipients).join(" ")}`, filter.text)) return false;
  return true;
}

/** Follows a back-reference to an earlier method's result: only the paths the workspace uses. */
function resolveReference(reference, responses) {
  const earlier = responses.find(([, , callId]) => callId === reference.resultOf);
  if (!earlier) throw new Error(`No result for ${reference.resultOf}`);
  if (reference.path === "/ids") return earlier[1].ids;
  if (reference.path === "/list/*/id") return earlier[1].list.map((entry) => entry.id);
  if (reference.path === "/list/*/emailIds") return earlier[1].list.flatMap((entry) => entry.emailIds);
  throw new Error(`Unsupported path ${reference.path}`);
}

function registryGet(list, args, shape) {
  const wanted = args.ids ? list.filter((entry) => args.ids.includes(entry.id)) : list;
  return { list: wanted.map(shape), notFound: (args.ids ?? []).filter((wantedId) => !list.some((entry) => entry.id === wantedId)), state: String(state.next) };
}

/** The leaves of a body given whole: the parts with content, in order. */
const partsOf = (part) => part.subParts?.length ? part.subParts.flatMap(partsOf) : [part];

/** Whether an email meets an Email/query FilterCondition (RFC 8621, section 4.4.1): every property given, together. */
function matches(email, filter) {
  if (!filter) return true;
  if (filter.operator) {
    const results = (filter.conditions ?? []).map((condition) => matches(email, condition));
    return filter.operator === "AND" ? results.every(Boolean) : filter.operator === "OR" ? results.some(Boolean) : !results.some(Boolean);
  }
  const has = (haystack, needle) => String(haystack ?? "").toLowerCase().includes(String(needle).toLowerCase());
  const people = (list) => (list ?? []).map((entry) => `${entry.name ?? ""} ${entry.email}`).join(" ");
  if (filter.inMailbox && !email.mailboxIds[filter.inMailbox]) return false;
  if (filter.inMailboxOtherThan && filter.inMailboxOtherThan.some((box) => email.mailboxIds[box])) return false;
  if (filter.from && !has(people(email.from), filter.from)) return false;
  if (filter.to && !has(people(email.to), filter.to)) return false;
  if (filter.cc && !has(people(email.cc), filter.cc)) return false;
  if (filter.bcc && !has(people(email.bcc), filter.bcc)) return false;
  if (filter.subject && !has(email.subject, filter.subject)) return false;
  if (filter.body && !has(email.text, filter.body)) return false;
  if (filter.text && ![people(email.from), people(email.to), people(email.cc), email.subject, email.text].some((part) => has(part, filter.text))) return false;
  if (filter.after && !(email.receivedAt >= new Date(filter.after).toISOString())) return false;
  if (filter.before && !(email.receivedAt < new Date(filter.before).toISOString())) return false;
  if (filter.hasAttachment !== undefined && Boolean(email.attachments?.length) !== filter.hasAttachment) return false;
  if (filter.header && !(filter.header[0].toLowerCase() === "message-id" && (email.messageId ?? []).map(bare).includes(bare(filter.header[1])))) return false;
  return true;
}

/** An email as Email/get answers it, with the body values when they were asked for. */
function shown(email, args) {
  const text = email.text ?? "";
  const html = email.html ? [{ partId: "html", type: "text/html" }] : undefined;
  // A text part says the languages it declares (Content-Language), as Stalwart's does (RFC 8621, section 4.1.4).
  const plain = email.html && !email.text ? html : [{ partId: "text", type: "text/plain", language: email.language ?? null }];
  const parts = html ?? plain;
  const values = { ...(html ? { html: { value: email.html, isEncodingProblem: false, isTruncated: false } } : {}), ...(plain !== html ? { text: { value: text, isEncodingProblem: false, isTruncated: false } } : {}) };
  return {
    blobId: `raw-${email.id}`,
    id: email.id, threadId: email.threadId, mailboxIds: email.mailboxIds, keywords: email.keywords, messageId: email.messageId,
    inReplyTo: email.inReplyTo ?? null, references: email.references ?? null, from: email.from, to: email.to, cc: email.cc ?? [], bcc: email.bcc ?? [], replyTo: email.replyTo ?? null,
    subject: email.subject, receivedAt: email.receivedAt, sentAt: email.sentAt ?? email.receivedAt, preview: email.preview, size: text.length,
    hasAttachment: Boolean(email.attachments?.some((file) => !file.cid || file.disposition !== "inline")), attachments: (email.attachments ?? []).map((file) => ({ ...file, disposition: file.disposition ?? "attachment" })),
    ...Object.fromEntries((args.properties ?? []).filter(key => key.startsWith("header:")).map(key => [key, email.headers?.[key.split(":")[1]] ?? null])),
    textBody: plain, htmlBody: parts,
    ...(args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues ? { bodyValues: values } : {}),
  };
}

/** The account a call names: the caller's own, or a group it belongs to. */
function target(who, accountId) {
  if (!accountId || accountId === who.account.id) return who.account;
  return groupsOf(who.account).find((group) => group.id === accountId);
}

function run(name, args, who, responses, created) {
  if (name === "Core/echo") return args;
  if (name.startsWith("x:")) {
    if (!who.admin) return ["error", { type: "forbidden", description: "Administration is for administrators." }];
    switch (name) {
      case "x:Domain/get": return registryGet(state.domains, args, (domain) => ({ id: domain.id, "@type": "Domain", name: domain.name, enable: domain.enable }));
      case "x:Account/get": return registryGet(state.accounts, args, (account) => ({
        id: account.id, "@type": typeOf(account), name: account.name, domainId: account.domainId, emailAddress: account.emailAddress,
        ...(account.aliases?.length ? { emails: [...account.aliases] } : {}),
        ...(typeOf(account) === "User" ? { memberGroupIds: { ...account.memberGroupIds } } : {}), ...(account.description ? { description: account.description } : {}),
      }));
      case "x:NetworkListener/get": return registryGet(state.listeners, args, (listener) => listener);
      case "x:QueuedMessage/query": {
        const found = state.queue.filter((entry) => queueMatches(entry, args.filter));
        return { ids: found.slice(0, args.limit ?? 50).map((entry) => entry.id), position: 0, total: found.length, queryState: String(state.next), canCalculateChanges: false };
      }
      case "x:QueuedMessage/get": {
        const ids = args["#ids"] ? resolveReference(args["#ids"], responses) : args.ids;
        return registryGet(state.queue, { ...args, ids }, (entry) => entry);
      }
      // DKIM signatures (x:DkimSignature): the public key is the server's, made from a key pair it generates here.
      case "x:DkimSignature/query": {
        const found = state.dkim.filter((entry) => !args.filter?.domainId || entry.domainId === args.filter.domainId);
        return { ids: found.map((entry) => entry.id), position: 0, total: found.length, queryState: String(state.next), canCalculateChanges: false };
      }
      case "x:DkimSignature/get": {
        const ids = args["#ids"] ? resolveReference(args["#ids"], responses) : args.ids;
        return registryGet(state.dkim, { ...args, ids }, (entry) => entry);
      }
      case "x:DkimSignature/set": {
        const out = { created: {}, notCreated: {} };
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const ed25519 = value["@type"] === "Dkim1Ed25519Sha256" || value["@type"] === "Dkim2Ed25519Sha256";
          if (!state.domains.some((domain) => domain.id === value.domainId) || !value.selector) { out.notCreated[key] = { type: "invalidProperties" }; continue; }
          const { publicKey } = ed25519 ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 2048 });
          const der = publicKey.export({ type: "spki", format: "der" });
          const entry = { id: id("k"), "@type": value["@type"] ?? "Dkim1RsaSha256", domainId: value.domainId, selector: String(value.selector), stage: value.stage ?? "active",
            publicKey: (ed25519 ? der.subarray(der.length - 32) : der).toString("base64") };
          state.dkim.push(entry);
          out.created[key] = { id: entry.id, publicKey: entry.publicKey };
        }
        save();
        return out;
      }
      case "x:MtaStageRcpt/get": return { list: [{ id: "singleton", allowRelaying: { match: {}, else: state.relay } }], notFound: [], state: String(state.next) };
      case "x:Domain/set": case "x:Account/set": case "x:NetworkListener/set": case "x:MtaStageRcpt/set": {
        const out = { created: {}, notCreated: {}, updated: {}, notUpdated: {}, destroyed: [], notDestroyed: {} };
        for (const [key, value] of Object.entries(args.create ?? {})) {
          if (name === "x:Domain/set") {
            if (state.domains.some((domain) => domain.name === String(value.name).toLowerCase())) { out.notCreated[key] = { type: "alreadyExists" }; continue; }
            out.created[key] = { id: addDomain(String(value.name)).id };
          } else if (name === "x:Account/set") {
            const secret = Object.values(value.credentials ?? {}).find((credential) => credential["@type"] === "Password")?.secret;
            const domain = state.domains.find((entry) => entry.id === value.domainId);
            if (!["User", "Group"].includes(value["@type"]) || !value.name || !domain) { out.notCreated[key] = { type: "invalidProperties" }; continue; }
            if (accountByAddress(`${value.name}@${domain.name}`)) { out.notCreated[key] = { type: "alreadyExists" }; continue; }
            const account = addAccount(String(value.name), value.domainId, secret, value["@type"], value.description);
            out.created[key] = { id: account.id, emailAddress: account.emailAddress };
          } else if (name === "x:NetworkListener/set") {
            const listener = { id: id("l"), ...value };
            state.listeners.push(listener);
            out.created[key] = { id: listener.id };
          } else {
            out.notCreated[key] = { type: "singleton" };
          }
        }
        for (const [key, value] of Object.entries(args.update ?? {})) {
          if (name === "x:MtaStageRcpt/set" && key === "singleton" && value.allowRelaying) {
            state.relay = String(value.allowRelaying.else);
            out.updated[key] = null;
          } else if (name === "x:Account/set" && state.accounts.some((account) => account.id === key && typeOf(account) === "User")) {
            // A user's groups, set whole or one at a time by a patch (RFC 8620, section 5.3).
            const account = state.accounts.find((entry) => entry.id === key);
            account.memberGroupIds ??= {};
            for (const [path, flag] of Object.entries(value)) {
              if (path === "memberGroupIds") account.memberGroupIds = { ...flag };
              else if (path.startsWith("memberGroupIds/")) {
                const group = path.slice("memberGroupIds/".length);
                if (flag) account.memberGroupIds[group] = true; else delete account.memberGroupIds[group];
              } else if (path === "emails" && Array.isArray(flag)) {
                account.aliases = [...new Set(flag.map((item) => String(item).trim().toLowerCase()).filter(Boolean))];
              }
            }
            out.updated[key] = null;
          } else out.notUpdated[key] = { type: "notFound" };
        }
        for (const gone of args.destroy ?? []) {
          if (name === "x:NetworkListener/set" && state.listeners.some((listener) => listener.id === gone)) {
            state.listeners = state.listeners.filter((listener) => listener.id !== gone);
            out.destroyed.push(gone);
          } else if (name === "x:Account/set" && state.accounts.some((account) => account.id === gone)) {
            state.accounts = state.accounts.filter((account) => account.id !== gone);
            for (const account of state.accounts) delete account.memberGroupIds?.[gone];
            out.destroyed.push(gone);
          } else out.notDestroyed[gone] = { type: "notFound" };
        }
        save();
        return out;
      }
      default: return ["error", { type: "unknownMethod" }];
    }
  }
  if (!who.account) return ["error", { type: "accountNotFound" }];
  const account = target(who, args.accountId);
  if (!account) return ["error", { type: "accountNotFound" }];
  const own = account === who.account;
  switch (name) {
    case "SieveScript/query": return { accountId: account.id, ids: [], queryState: "1" };
    case "SieveScript/get": return { accountId: account.id, list: [], notFound: [], state: "1" };
    case "VacationResponse/get": return { accountId: account.id, state: String(account.vacationVersion ?? 0),
      list: [{ id: "singleton", isEnabled: false, ...account.vacation }], notFound: [] };
    case "VacationResponse/set": {
      if (!own) return ["error", { type: "forbidden" }];
      if (args.ifInState !== String(account.vacationVersion ?? 0)) return ["error", { type: "stateMismatch" }];
      account.vacation = { ...account.vacation, ...args.update.singleton };
      account.vacationVersion = (account.vacationVersion ?? 0) + 1;
      save();
      return { accountId: account.id, newState: String(account.vacationVersion), updated: { singleton: null } };
    }
    case "Mailbox/get": return { accountId: account.id, list: mailboxesOf(account).map((box) => ({ ...box, role: box.role ?? null, totalEmails: account.emails.filter((email) => email.mailboxIds[box.id]).length, unreadEmails: account.emails.filter((email) => email.mailboxIds[box.id] && !email.keywords.$seen).length })), notFound: [], state: "1" };
    case "Mailbox/set": {
      // RFC 8621, section 2.5: made with a name and maybe a role, renamed, and destroyed only empty unless asked otherwise.
      const boxes = mailboxesOf(account);
      const out = { accountId: account.id, created: {}, notCreated: {}, updated: {}, notUpdated: {}, destroyed: [], notDestroyed: {} };
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const name = String(value.name ?? "").trim();
        if (!name) { out.notCreated[key] = { type: "invalidProperties", properties: ["name"] }; continue; }
        if (boxes.some((box) => box.name.toLowerCase() === name.toLowerCase())) { out.notCreated[key] = { type: "invalidProperties", description: "A mailbox of that name exists." }; continue; }
        if (value.role && boxes.some((box) => box.role === value.role)) { out.notCreated[key] = { type: "invalidProperties", description: "A mailbox has that role." }; continue; }
        const box = { id: id("x"), name, role: value.role ?? null };
        boxes.push(box);
        out.created[key] = { id: box.id };
      }
      for (const [boxId, patch] of Object.entries(args.update ?? {})) {
        const box = boxes.find((entry) => entry.id === boxId);
        if (!box) { out.notUpdated[boxId] = { type: "notFound" }; continue; }
        if (patch.name !== undefined) box.name = String(patch.name);
        out.updated[boxId] = null;
      }
      for (const gone of args.destroy ?? []) {
        const box = boxes.find((entry) => entry.id === gone);
        if (!box) { out.notDestroyed[gone] = { type: "notFound" }; continue; }
        const inside = account.emails.filter((email) => email.mailboxIds[gone]);
        if (inside.length && !args.onDestroyRemoveEmails) { out.notDestroyed[gone] = { type: "mailboxHasEmail" }; continue; }
        account.emails = account.emails.filter((email) => !email.mailboxIds[gone]);
        account.mailboxes = boxes.filter((entry) => entry.id !== gone);
        out.destroyed.push(gone);
      }
      save();
      return out;
    }
    case "Identity/get": {
      const made = state.identities.filter((identity) => identity.accountId === account.id);
      return { accountId: account.id, list: [{ id: `identity-${account.id}`, email: account.emailAddress, name: account.name, textSignature: account.signature ?? "" }, ...made.map(({ accountId: _accountId, ...identity }) => identity)], notFound: [], state: String(account.identityVersion ?? 0) };
    }
    case "Identity/set": {
      // An account may send as its own address and, as Stalwart lets members since its issue 485, as its groups'.
      if (args.ifInState !== undefined && args.ifInState !== String(account.identityVersion ?? 0)) return ["error", { type: "stateMismatch" }];
      const out = { accountId: account.id, created: {}, notCreated: {}, updated: {}, notUpdated: {} };
      for (const [key, value] of Object.entries(args.update ?? {})) {
        if (!own || key !== `identity-${account.id}` || typeof value.textSignature !== "string") { out.notUpdated[key] = { type: "forbidden" }; continue; }
        account.signature = value.textSignature;
        out.updated[key] = null;
      }
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const email = String(value.email ?? "").toLowerCase();
        if (!own || ![account.emailAddress, ...groupsOf(account).map((group) => group.emailAddress)].includes(email)) { out.notCreated[key] = { type: "forbiddenFrom", description: `${account.emailAddress} may not send as ${email}.` }; continue; }
        const identity = { id: id("i"), accountId: account.id, email, name: value.name ?? "" };
        state.identities.push(identity);
        out.created[key] = { id: identity.id };
      }
      if (Object.keys(out.created).length || Object.keys(out.updated).length) account.identityVersion = (account.identityVersion ?? 0) + 1;
      save();
      return out;
    }
    case "Thread/get": {
      const list = (args.ids ?? []).map((threadId) => ({ id: threadId, emailIds: account.emails.filter((email) => email.threadId === threadId).sort((left, right) => left.receivedAt.localeCompare(right.receivedAt)).map((email) => email.id) })).filter((thread) => thread.emailIds.length);
      return { accountId: account.id, list, notFound: (args.ids ?? []).filter((wanted) => !list.some((thread) => thread.id === wanted)), state: "1" };
    }
    case "Email/query": {
      const found = account.emails.filter((email) => matches(email, args.filter)).sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
      const position = args.position ?? 0;
      return { accountId: account.id, ids: found.slice(position, position + (args.limit ?? 50)).map((email) => email.id), ...(args.calculateTotal ? { total: found.length } : { total: found.length }), position, queryState: "1", canCalculateChanges: false };
    }
    case "Email/get": {
      const ids = args["#ids"] ? resolveReference(args["#ids"], responses) : args.ids ?? account.emails.map((email) => email.id);
      const list = ids.map((wanted) => account.emails.find((email) => email.id === wanted)).filter(Boolean).map((email) => shown(email, args));
      for (const email of list) changeAfterRead(account.emails.find((each) => each.id === email.id));
      return { accountId: account.id, list, notFound: ids.filter((wanted) => !account.emails.some((email) => email.id === wanted)), state: "1" };
    }
    case "Email/set": {
      const out = { accountId: account.id, created: {}, notCreated: {}, updated: {}, notUpdated: {}, destroyed: [], notDestroyed: {} };
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const htmlPart = (value.htmlBody ?? []).find((part) => part.type === "text/html")?.partId;
        // A body given whole (bodyStructure): its text parts are the text, and an iCalendar part is kept with its method.
        const leaves = value.bodyStructure ? partsOf(value.bodyStructure) : [];
        const calendarPart = leaves.find((part) => /^text\/calendar/i.test(part["header:Content-Type"] ?? part.type ?? ""));
        const textParts = value.bodyStructure ? leaves.filter((part) => part !== calendarPart && /^text\/plain/i.test(part.type ?? part["header:Content-Type"] ?? "text/plain")) : undefined;
        const text = textParts
          ? textParts.map((part) => value.bodyValues?.[part.partId]?.value ?? "").join("\n")
          : Object.entries(value.bodyValues ?? {}).filter(([partId]) => partId !== htmlPart).map(([, part]) => part.value).join("\n");
        const language = (textParts ?? value.textBody ?? [])[0]?.language;
        const calendarBlob = calendarPart && state.blobs[calendarPart.blobId];
        if (calendarPart && !calendarBlob?.accounts.includes(account.id)) {
          out.notCreated[key] = { type: "blobNotFound", notFound: [calendarPart.blobId] };
          continue;
        }
        const calendar = calendarPart ? {
          method: /method=([A-Za-z-]+)/.exec(calendarPart["header:Content-Type"] ?? "")?.[1] ?? null,
          content: Buffer.from(calendarBlob.data, "base64").toString("utf8"),
        } : undefined;
        // Header fields given one by one (RFC 8621, section 4.1.3), such as Auto-Submitted, kept as they were given.
        const headers = Object.fromEntries(Object.entries(value).filter(([key]) => key.startsWith("header:")).map(([key, given]) => [key.split(":")[1], String(given).trim()]));
        const files = [];
        for (const file of value.attachments ?? []) {
          const blob = state.blobs[file.blobId];
          if (!blob || !blob.accounts.includes(account.id)) { files.length = 0; out.notCreated[key] = { type: "blobNotFound", notFound: [file.blobId] }; break; }
          files.push({ blobId: file.blobId, name: file.name ?? null, type: file.type ?? blob.type, size: Buffer.from(blob.data, "base64").length,
            ...(file.cid ? { cid: file.cid } : {}), ...(file.disposition ? { disposition: file.disposition } : {}) });
        }
        if (out.notCreated[key]) continue;
        const email = keep(account, {
          mailboxIds: value.mailboxIds ?? {}, keywords: value.keywords ?? {}, messageId: value.messageId ?? [`${randomUUID()}@stand-in`],
          inReplyTo: value.inReplyTo ?? undefined, references: value.references ?? undefined,
          from: value.from ?? [], to: value.to ?? [], cc: value.cc ?? [], bcc: value.bcc ?? [], replyTo: value.replyTo, subject: value.subject ?? "", text, preview: text.slice(0, 256),
          attachments: files, receivedAt: value.receivedAt ? new Date(value.receivedAt).toISOString() : new Date().toISOString(),
          // Its own Date as written, with the sender's offset, and the languages its text declares (G7).
          ...(value.sentAt ? { sentAt: value.sentAt } : {}), ...(language ? { language } : {}),
          ...(calendar ? { calendar } : {}), ...(Object.keys(headers).length ? { headers } : {}),
          ...(htmlPart ? { html: value.bodyValues?.[htmlPart]?.value ?? "" } : {}),
        });
        out.created[key] = { id: email.id, threadId: email.threadId, blobId: `blob-${email.id}` };
        created[`#${key}`] = email.id;
      }
      for (const [emailId, patch] of Object.entries(args.update ?? {})) {
        const email = account.emails.find((entry) => entry.id === emailId);
        if (!email) { out.notUpdated[emailId] = { type: "notFound" }; continue; }
        for (const [path, flag] of Object.entries(patch)) {
          const [field, which] = path.split("/");
          if (field === "keywords" && which === undefined) email.keywords = { ...flag };
          else if (field === "keywords") { if (flag) email.keywords[which] = true; else delete email.keywords[which]; }
          if (field === "mailboxIds" && which === undefined) email.mailboxIds = { ...flag };
          else if (field === "mailboxIds") { if (flag) email.mailboxIds[which] = true; else delete email.mailboxIds[which]; }
        }
        out.updated[emailId] = null;
      }
      for (const gone of args.destroy ?? []) {
        if (account.emails.some((email) => email.id === gone)) { account.emails = account.emails.filter((email) => email.id !== gone); out.destroyed.push(gone); }
        else out.notDestroyed[gone] = { type: "notFound" };
      }
      save();
      return out;
    }
    case "Email/copy": {
      // RFC 8620, section 5.4: from an account the caller may read into another, and the original gone on request.
      const from = target(who, args.fromAccountId);
      if (!from) return ["error", { type: "fromAccountNotFound" }];
      const out = { fromAccountId: from.id, accountId: account.id, created: {}, notCreated: {} };
      const extra = [];
      const destroyed = [];
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const original = from.emails.find((email) => email.id === value.id);
        if (!original) { out.notCreated[key] = { type: "notFound" }; continue; }
        for (const file of original.attachments ?? []) if (state.blobs[file.blobId] && !state.blobs[file.blobId].accounts.includes(account.id)) state.blobs[file.blobId].accounts.push(account.id);
        const { id: _id, threadId: _threadId, ...rest } = original;
        const copy = keep(account, { ...rest, mailboxIds: value.mailboxIds ?? {}, keywords: value.keywords ?? original.keywords, receivedAt: value.receivedAt ?? original.receivedAt });
        out.created[key] = { id: copy.id, threadId: copy.threadId };
        destroyed.push(original.id);
      }
      if (args.onSuccessDestroyOriginal && destroyed.length) {
        from.emails = from.emails.filter((email) => !destroyed.includes(email.id));
        extra.push(["Email/set", { accountId: from.id, destroyed }]);
      }
      save();
      return [out, ...extra];
    }
    case "Blob/copy": {
      const from = target(who, args.fromAccountId);
      if (!from) return ["error", { type: "fromAccountNotFound" }];
      const out = { fromAccountId: from.id, accountId: account.id, copied: {}, notCopied: {} };
      for (const blobId of args.blobIds ?? []) {
        const blob = state.blobs[blobId];
        if (!blob || !blob.accounts.includes(from.id)) { out.notCopied[blobId] = { type: "blobNotFound" }; continue; }
        if (!blob.accounts.includes(account.id)) blob.accounts.push(account.id);
        out.copied[blobId] = blobId;
      }
      save();
      return out;
    }
    case "EmailSubmission/set": {
      if (!own) return ["error", { type: "accountNotSupportedByMethod", description: "Mail is submitted from the member's own account." }];
      const out = { accountId: account.id, created: {}, notCreated: {} };
      const extra = [];
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const emailId = created[value.emailId] ?? value.emailId;
        const email = account.emails.find((entry) => entry.id === emailId);
        if (!email) { out.notCreated[key] = { type: "invalidProperties", description: "No such email." }; continue; }
        const identity = value.identityId === `identity-${account.id}` ? { email: account.emailAddress } : state.identities.find((entry) => entry.id === value.identityId && entry.accountId === account.id);
        if (!identity) { out.notCreated[key] = { type: "invalidProperties", description: "No such identity." }; continue; }
        if (addresses(email.from)[0] !== identity.email) { out.notCreated[key] = { type: "forbiddenFrom", description: "The From address is not the identity's." }; continue; }
        const mailFrom = value.envelope?.mailFrom;
        if (mailFrom && String(mailFrom.email).toLowerCase() !== identity.email) { out.notCreated[key] = { type: "forbiddenMailFrom", description: "The envelope's MAIL FROM is not the identity's." }; continue; }
        const recipients = value.envelope?.rcptTo?.map((rcpt) => String(rcpt.email).toLowerCase()) ?? [...addresses(email.to), ...addresses(email.cc), ...addresses(email.bcc)];
        const deliveryStatus = deliver(account, email, recipients);
        const accepted = Object.values(deliveryStatus).some((status) => status.smtpReply.startsWith("2"));
        const submission = id("s");
        created[`#${key}`] = submission;
        out.created[key] = { id: submission, undoStatus: accepted ? "pending" : "final", sendAt: new Date().toISOString() };
        const envelope = { mailFrom: { email: identity.email, parameters: mailFrom?.parameters ?? null }, rcptTo: recipients.map((rcpt) => ({ email: rcpt, parameters: null })) };
        state.submissions.push({ id: submission, accountId: account.id, emailId: email.id, identityId: value.identityId, envelope, deliveryStatus, sendAt: out.created[key].sendAt, undoStatus: "final" });
        queue(identity.email, deliveryStatus, out.created[key].sendAt, mailFrom?.parameters?.ENVID ?? null);
        const onSuccess = args.onSuccessUpdateEmail?.[`#${key}`];
        if (onSuccess) {
          for (const [path, flag] of Object.entries(onSuccess)) {
            const [field, which] = path.split("/");
            if (field === "mailboxIds") { if (flag) email.mailboxIds[which] = true; else delete email.mailboxIds[which]; }
            if (field === "keywords") { if (flag) email.keywords[which] = true; else delete email.keywords[which]; }
          }
          extra.push(["Email/set", { accountId: account.id, updated: { [email.id]: null } }]);
        }
        // RFC 8621, section 7.5: the message destroyed once submitted, as one that should not be kept.
        if ((args.onSuccessDestroyEmail ?? []).includes(`#${key}`)) {
          account.emails = account.emails.filter((entry) => entry.id !== email.id);
          extra.push(["Email/set", { accountId: account.id, destroyed: [email.id] }]);
        }
      }
      save();
      return [out, ...extra];
    }
    case "EmailSubmission/get": {
      const mine = state.submissions.filter((entry) => entry.accountId === account.id);
      const ids = args["#ids"] ? resolveReference(args["#ids"], responses) : (args.ids ?? mine.map((entry) => entry.id)).map((value) => created[value] ?? value);
      if (ids.some((id) => id.startsWith("#"))) return ["error", { type: "invalidResultReference" }];
      const list = ids.map((wanted) => mine.find((entry) => entry.id === wanted)).filter(Boolean).map(({ accountId: _accountId, ...entry }) => entry);
      return { accountId: account.id, list, notFound: ids.filter((wanted) => !mine.some((entry) => entry.id === wanted)), state: "1" };
    }
    case "EmailSubmission/query": {
      const wanted = args.filter?.emailIds;
      const found = state.submissions.filter((entry) => entry.accountId === account.id && (!wanted || wanted.includes(entry.emailId)));
      return { accountId: account.id, ids: found.slice(0, args.limit ?? 50).map((entry) => entry.id), position: 0, total: found.length, queryState: "1", canCalculateChanges: false };
    }
    default: return ["error", { type: "unknownMethod" }];
  }
}

/** A message's whole RFC 5322 form, written from the stand-in's record, as Stalwart serves a message's blob. */
function rawOf(email) {
  const CRLF = "\r\n";
  const list = (people) => (people ?? []).map((entry) => entry.name ? `"${entry.name}" <${entry.email}>` : entry.email).join(", ");
  const head = [`From: ${list(email.from)}`, `To: ${list(email.to)}`, ...(email.cc?.length ? [`Cc: ${list(email.cc)}`] : []),
    `Subject: =?UTF-8?B?${Buffer.from(email.subject ?? "", "utf8").toString("base64")}?=`, `Date: ${new Date(email.receivedAt).toUTCString()}`,
    ...(email.messageId?.length ? [`Message-ID: <${bare(email.messageId[0])}>`] : []), ...(email.inReplyTo?.length ? [`In-Reply-To: <${bare(email.inReplyTo[0])}>`] : []), "MIME-Version: 1.0",
    ...Object.entries(email.headers ?? {}).map(([name, value]) => `${name}: ${value}`)];
  const textPart = ["Content-Type: text/plain; charset=UTF-8", ...(email.language?.length ? [`Content-Language: ${email.language.join(", ")}`] : []), "Content-Transfer-Encoding: base64", "", Buffer.from(email.text ?? "", "utf8").toString("base64")].join(CRLF);
  if (email.calendar) {
    const calendarPart = [`Content-Type: text/calendar; charset=UTF-8${email.calendar.method ? `; method=${email.calendar.method}` : ""}`, "Content-Transfer-Encoding: base64", "", Buffer.from(email.calendar.content, "utf8").toString("base64")].join(CRLF);
    return Buffer.from([...head, `Content-Type: multipart/alternative; boundary="alt"`, "", "--alt", textPart, "--alt", calendarPart, "--alt--", ""].join(CRLF));
  }
  const htmlPart = email.html ? ["Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(email.html, "utf8").toString("base64")].join(CRLF) : undefined;
  const files = (email.attachments ?? []).map((file) => [`Content-Type: ${file.type ?? "application/octet-stream"}`, "Content-Transfer-Encoding: base64",
    ...(file.cid ? [`Content-ID: <${file.cid}>`] : []), `Content-Disposition: ${file.disposition === "inline" ? "inline" : "attachment"}${file.name ? `; filename="${file.name}"` : ""}`, "",
    state.blobs[file.blobId]?.data ?? ""].join(CRLF));
  const body = htmlPart ? `Content-Type: multipart/alternative; boundary="alt"${CRLF}${CRLF}--alt${CRLF}${textPart}${CRLF}--alt${CRLF}${htmlPart}${CRLF}--alt--` : textPart;
  if (!files.length) return Buffer.from([...head, body, ""].join(CRLF));
  return Buffer.from([...head, `Content-Type: multipart/mixed; boundary="mixed"`, "", "--mixed", body, ...files.map((file) => `--mixed${CRLF}${file}`), "--mixed--", ""].join(CRLF));
}

/*
 * For the tests of what a confirmation binds (issue #479), with JMAP_TEST_CHANGES=1: POST /test/changes as the
 * administrator, with { email, after, to }, changes that email's recipients in place once it has been read `after` more
 * times, as a mail server that edits a draft under the same id would while a send is on its way. Answers how often each
 * email was read, which GET /test/changes also answers.
 */
const changes = new Map();
const reads = new Map();
function changeAfterRead(email) {
  if (!email) return;
  reads.set(email.id, (reads.get(email.id) ?? 0) + 1);
  const change = changes.get(email.id);
  if (!change || --change.after > 0) return;
  changes.delete(email.id);
  email.to = change.to.map((address) => ({ name: null, email: address }));
  save();
}

/** The first request that submits mail is answered this much later, once, as a submission that times out. */
let slowSubmission = Number(process.env.JMAP_SLOW_SUBMISSION_MS ?? 0);

const server = createServer((request, response) => {
  const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const who = caller(request);
  if (!who) { response.writeHead(401, { "www-authenticate": "Basic realm=\"Stalwart\"" }); response.end(); return; }
  const path = new URL(request.url, "http://stand-in").pathname;
  if (request.method === "GET" && path === "/.well-known/jmap") {
    if (!who.account) { send(404, { type: "about:blank", status: 404, detail: "The administrator has no mail account." }); return; }
    send(200, session(who));
    return;
  }
  // Blobs (RFC 8620, section 6): uploaded into an account the caller may write, downloaded from one it may read.
  const upload = /^\/jmap\/upload\/([^/]+)\/?$/.exec(path);
  if (request.method === "POST" && upload) {
    const account = who.account && target(who, decodeURIComponent(upload[1]));
    if (!account) { send(404, { type: "about:blank", status: 404 }); return; }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const blobId = `B${randomUUID().replaceAll("-", "")}`;
      const type = request.headers["content-type"] ?? "application/octet-stream";
      state.blobs[blobId] = { data: bytes.toString("base64"), type, accounts: [account.id] };
      save();
      send(201, { accountId: account.id, blobId, type, size: bytes.length });
    });
    return;
  }
  const download = /^\/jmap\/download\/([^/]+)\/([^/]+)\/([^/]*)$/.exec(path);
  if (request.method === "GET" && download) {
    const account = who.account && target(who, decodeURIComponent(download[1]));
    const raw = /^raw-(.+)$/.exec(decodeURIComponent(download[2]));
    if (raw) {
      const email = account?.emails.find((entry) => entry.id === raw[1]);
      if (!email) { send(404, { type: "about:blank", status: 404 }); return; }
      response.writeHead(200, { "content-type": "message/rfc822" });
      response.end(rawOf(email));
      return;
    }
    const blob = state.blobs[decodeURIComponent(download[2])];
    if (!account || !blob || !blob.accounts.includes(account.id)) { send(404, { type: "about:blank", status: 404 }); return; }
    response.writeHead(200, { "content-type": new URL(request.url, "http://stand-in").searchParams.get("accept") || blob.type });
    response.end(Buffer.from(blob.data, "base64"));
    return;
  }
  if (process.env.JMAP_TEST_CHANGES === "1" && path === "/test/changes" && who.admin) {
    if (request.method === "GET") { send(200, { reads: Object.fromEntries(reads) }); return; }
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { email, after, to } = JSON.parse(body);
      changes.set(email, { after, to });
      send(200, { reads: Object.fromEntries(reads) });
    });
    return;
  }
  if (request.method === "POST" && path === "/jmap/") {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      let parsed;
      try { parsed = JSON.parse(body); } catch { send(400, { type: "urn:ietf:params:jmap:error:notJSON" }); return; }
      const responses = [];
      const created = {};
      for (const [name, args, callId] of parsed.methodCalls ?? []) {
        try {
          const answer = run(name, args ?? {}, who, responses, created);
          if (Array.isArray(answer) && answer[0] === "error") responses.push(["error", answer[1], callId]);
          else if (Array.isArray(answer)) {
            responses.push([name, answer[0], callId]);
            for (const [more, value] of answer.slice(1)) responses.push([more, value, callId]);
          } else responses.push([name, answer, callId]);
        } catch (error) {
          responses.push(["error", { type: "serverFail", description: String(error.message) }, callId]);
        }
      }
      const answer = () => send(200, { methodResponses: responses, sessionState: String(state.next) });
      if (slowSubmission > 0 && (parsed.methodCalls ?? []).some(([name]) => name === "EmailSubmission/set")) {
        const delay = slowSubmission;
        slowSubmission = 0;
        setTimeout(answer, delay);
      } else answer();
    });
    return;
  }
  send(404, { type: "about:blank", status: 404 });
});

function where() {
  if (recovery) return { host: process.env.STALWART_RECOVERY_MODE_BIND || "::", port: Number(process.env.STALWART_RECOVERY_MODE_PORT || 8080) };
  if (!configPath) return { host: "127.0.0.1", port: Number(process.env.PORT ?? 0) };
  const http = state.listeners.find((listener) => listener.protocol === "http");
  if (!http) { console.error("No HTTP listener is configured."); process.exit(1); }
  const bind = Object.keys(http.bind)[0];
  const colon = bind.lastIndexOf(":");
  return { host: bind.slice(0, colon).replace(/^\[|\]$/g, ""), port: Number(bind.slice(colon + 1)) };
}

const { host, port } = where();
server.listen(port, host, () => {
  const address = server.address();
  console.log(`JMAP stand-in at http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`);
});
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
