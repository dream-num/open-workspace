#!/usr/bin/env node
// A small stand-in for the mail providers people connect (E3), enough for Mail's tests: Google's OAuth and the Gmail
// API, Microsoft Entra's OAuth and Microsoft Graph's mail, and an IMAP and an SMTP server. It is not any of them:
// messages are records in memory, delivered at once to the stand-in's own people, and nothing leaves the process.
//
// Started with PORT (0 for any), it prints one line: `Mail providers stand-in {"http":…,"imap":…,"smtp":…}`.
//
// - Google: GET /google/authorize signs in whoever POST /control/next named for "gmail" (else ada@gmail.test) at once
//   and sends the browser back with a code; POST /google/token takes the code with its PKCE verifier and the client's
//   secret (CLIENT_ID, CLIENT_SECRET), and a refresh token unless POST /control/revoke ended the grant. The Gmail API
//   answers /gmail/v1/users/me/{profile, messages, threads, messages/send, messages/batchModify} for the token's person,
//   and (E2's second part) labels with their counts, a message's trash and untrash, and drafts. Its search leaves the
//   Trash out unless in:trash asks for it, as Gmail's does; labelIds narrows a list to a label.
// - Microsoft: /microsoft/<tenant>/oauth2/v2.0/{authorize,token} the same way (else ada@contoso.test). Graph answers
//   /v1.0/me and /v1.0/{me|users/<address>}/{mailFolders, messages, createReply, send, attachments}, and (E2's second
//   part) each well-known folder's counts and a message's move to deleteditems, archive or inbox. A mailbox shared
//   with someone is read by them; sent as only where it says so: team@contoso.test lets ada@contoso.test read and send
//   as it, board@contoso.test lets her read only, and Graph refuses her send with ErrorSendAsDenied.
// - IMAP and SMTP, without TLS on 127.0.0.1: grace@imap.test signs in with "imap-app-password"; mail sent by SMTP to
//   one of the stand-in's people arrives in their inbox, to refused.test is refused with 550.
// - E3's second part. Gmail's delegation: POST /control/service-account {clientEmail, publicKey} registers a service
//   account with domain-wide delegation, whose RS256 assertion (grant urn:ietf:params:oauth:grant-type:jwt-bearer) at
//   /google/token gives a token for its `sub`, any *@gmail.test; such a token reads /gmail/v1/users/<sub>/… and
//   /gmail/v1/users/<sub>/settings/delegates/<email>, which no person's token may. boss@gmail.test delegates to
//   ada@gmail.test (accepted), ceo@gmail.test to her too (pending); POST /control/delegate {delegator, delegate,
//   status} changes that, a status of null removes it. A person's token reaches only /users/me or their own address.
// - OAuth for IMAP: /imap-oauth/{authorize,token} as Google's, signing in whoever /control/next named for "imap" (else
//   grace@imap.test). The IMAP server offers AUTHENTICATE OAUTHBEARER and XOAUTH2 (without SASL-IR, so the first
//   message follows a continuation), the SMTP server AUTH XOAUTH2 only; each takes a token for the user it names, and
//   answers any other with an error challenge before it refuses, as RFC 7628 and Google's XOAUTH2 say.
// POST /control/deliver puts a message into a mailbox: {provider, to, from, subject, text, file?}. Gmail accepts receivedAt in milliseconds.
import { createHash, createVerify, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTcp } from "node:net";

const CLIENT_ID = process.env.CLIENT_ID ?? "stand-in-client";
const CLIENT_SECRET = process.env.CLIENT_SECRET ?? "stand-in-secret";
const IMAP_USERS = { "grace@imap.test": "imap-app-password" };
const SHARED = { "team@contoso.test": { readers: ["ada@contoso.test"], senders: ["ada@contoso.test"] }, "board@contoso.test": { readers: ["ada@contoso.test"], senders: [] } };

const next = { gmail: "ada@gmail.test", microsoft: "ada@contoso.test", imap: "grace@imap.test" };
const serviceAccounts = new Map(); // client email -> public key (PEM)
const delegates = new Map([["boss@gmail.test", new Map([["ada@gmail.test", "accepted"]])], ["ceo@gmail.test", new Map([["ada@gmail.test", "pending"]])]]);
const codes = new Map(); // code -> { provider, address, challenge, redirect }
const tokens = new Map(); // access token -> { provider, address }
let importLifetime = 3600;
const refreshes = new Map(); // refresh token -> { provider, address }
const revoked = new Set(); // "provider address"
const stats = { gmailLists: 0, gmailMessageReads: 0, refreshCalls: 0, revokeCalls: 0, revokedTokens: [] };

// --- Messages -----------------------------------------------------------------------------------------------------
let counter = 1;
const newId = (prefix) => `${prefix}${(counter++).toString(36)}${randomBytes(3).toString("hex")}`;
const CRLF = "\r\n";
function rawMessage({ from, to = [], cc = [], subject = "", text = "", messageId = `${randomUUID()}@stand-in.test`, file, date = new Date() }) {
  const head = [`From: ${from}`, `To: ${to.join(", ")}`, ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []), `Subject: ${subject}`, `Date: ${date.toUTCString()}`, `Message-ID: <${messageId}>`, "MIME-Version: 1.0"];
  if (!file) return Buffer.from([...head, "Content-Type: text/plain; charset=UTF-8", "", text, ""].join(CRLF));
  const boundary = "stand-in-boundary";
  return Buffer.from([...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", `--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "", text,
    `--${boundary}`, `Content-Type: text/plain`, `Content-Disposition: attachment; ${file.parameters ?? `filename="${file.name}"`}`, "Content-Transfer-Encoding: base64", "", Buffer.from(file.content).toString("base64"),
    `--${boundary}--`, ""].join(CRLF));
}
/** The headers of a raw message, unfolded, by lower-case name. */
function headersOf(raw) {
  const text = raw.toString("utf8");
  const end = text.search(/\r?\n\r?\n/);
  const map = {};
  for (const line of (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) map[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return map;
}
const addresses = (value) => [...(value ?? "").matchAll(/[^\s<>,;"]+@[^\s<>,;"]+/g)].map((match) => match[0].toLowerCase());
const bodyText = (raw) => { const text = raw.toString("utf8"); const end = text.search(/\r?\n\r?\n/); return end < 0 ? "" : text.slice(end).trim(); };

// --- Gmail ----------------------------------------------------------------------------------------------------------
const gmail = new Map(); // address -> messages [{ id, threadId, labelIds, internalDate, raw, draftId? }]
const gmailLabels = new Map(); // address -> the person's own labels [{ id, name }]
const GMAIL_SYSTEM = ["INBOX", "SENT", "DRAFT", "TRASH", "SPAM", "UNREAD", "STARRED", "IMPORTANT"];
const gmailBox = (address) => { if (!gmail.has(address)) gmail.set(address, []); return gmail.get(address); };
function gmailPut(address, raw, labels, threadId) {
  const message = { id: newId("g"), threadId: threadId ?? newId("t"), labelIds: labels, internalDate: String(Date.now()), raw };
  gmailBox(address).push(message);
  return message;
}
function gmailMatches(message, q) {
  const headers = headersOf(message.raw);
  const words = [...q.matchAll(/(-?)([a-z0-9]+:)?("[^"]*"|\S+)/gi)];
  return words.every(([, negate, key, raw]) => {
    const value = raw.replace(/^"|"$/g, "").toLowerCase();
    let ok;
    switch ((key ?? "").toLowerCase()) {
      case "in:": ok = message.labelIds.includes({ inbox: "INBOX", sent: "SENT", drafts: "DRAFT" }[value] ?? value.toUpperCase()); break;
      case "from:": ok = (headers.from ?? "").toLowerCase().includes(value); break;
      case "to:": ok = `${headers.to ?? ""} ${headers.cc ?? ""}`.toLowerCase().includes(value); break;
      case "subject:": ok = (headers.subject ?? "").toLowerCase().includes(value); break;
      case "after:": ok = Number(message.internalDate) >= Number(value) * 1000; break;
      case "before:": ok = Number(message.internalDate) < Number(value) * 1000; break;
      case "has:": ok = /content-disposition: attachment/i.test(message.raw.toString("utf8")); break;
      case "rfc822msgid:": ok = (headers["message-id"] ?? "").replace(/[<>]/g, "") === value.replace(/[<>]/g, ""); break;
      default: ok = message.raw.toString("utf8").toLowerCase().includes(`${key ?? ""}${value}`);
    }
    return negate ? !ok : ok;
  });
}

// --- Microsoft Graph ------------------------------------------------------------------------------------------------
const outlook = new Map(); // address -> messages
const outlookBox = (address) => { if (!outlook.has(address)) outlook.set(address, []); return outlook.get(address); };
const folderId = (address, folder) => `${address}:${folder}`;
const who = (address) => ({ emailAddress: { address, name: address.split("@")[0] } });
const addressOf = (entry) => String(entry?.emailAddress?.address ?? "").toLowerCase();
function outlookPut(address, fields, folder = "inbox") {
  const message = {
    id: newId("m"), conversationId: newId("c"), internetMessageId: `<${randomUUID()}@outlook.stand-in.test>`, toRecipients: [], ccRecipients: [], bccRecipients: [], replyTo: [],
    // Graph gives the sent date in UTC, as it does the received one: the sender's offset does not come through.
    subject: "", body: { contentType: "text", content: "" }, receivedDateTime: new Date().toISOString(), sentDateTime: new Date().toISOString(), isRead: folder !== "inbox", isDraft: folder === "drafts",
    parentFolderId: folderId(address, folder), attachments: [], props: {}, ...fields,
  };
  message.hasAttachments = message.attachments.length > 0;
  outlookBox(address).push(message);
  return message;
}
const shown = (message) => {
  const { attachments: _attachments, props: _props, ...rest } = message;
  return { ...rest, bodyPreview: message.body.content.slice(0, 100), hasAttachments: message.attachments.length > 0 };
};
function kqlMatches(message, search) {
  return search.split(/\s+AND\s+/).every((part) => {
    const match = /^([a-z]+)(:|>=|<=)(.*)$/i.exec(part.trim());
    const value = (match ? match[3] : part).replace(/\\?"/g, "").toLowerCase();
    const field = match?.[1].toLowerCase();
    if (field === "from") return message.from?.emailAddress.address.includes(value);
    if (field === "to") return [...message.toRecipients, ...message.ccRecipients].some((entry) => entry.emailAddress.address.includes(value));
    if (field === "subject") return message.subject.toLowerCase().includes(value);
    if (field === "body") return message.body.content.toLowerCase().includes(value);
    if (field === "received") return match[2] === ">=" ? message.receivedDateTime.slice(0, 10) >= value : message.receivedDateTime.slice(0, 10) <= value;
    if (field === "hasattachments") return String(message.attachments.length > 0) === value;
    return `${message.subject} ${message.body.content} ${message.from?.emailAddress.address}`.toLowerCase().includes(value);
  });
}
function outlookDeliver(message, from) {
  for (const recipient of [...message.toRecipients, ...message.ccRecipients, ...message.bccRecipients].map((entry) => entry.emailAddress.address.toLowerCase())) {
    if (recipient.endsWith("@gmail.test")) gmailPut(recipient, rawMessage({ from, to: [recipient], subject: message.subject, text: message.body.content }), ["INBOX", "UNREAD"]);
    else outlookPut(recipient, { from: who(from), toRecipients: message.toRecipients, ccRecipients: message.ccRecipients, subject: message.subject, body: { ...message.body }, internetMessageId: message.internetMessageId });
  }
}

// --- IMAP mailboxes -------------------------------------------------------------------------------------------------
const imap = new Map(); // address -> { INBOX: [...], Sent: [...], Drafts: [...] } each { uid, flags, date, raw }
let idleEnabled = true;
const idleClients = new Set();
const imapBox = (address) => { if (!imap.has(address)) imap.set(address, { folders: { INBOX: [], Sent: [], Drafts: [], Archive: [], Trash: [] }, next: 1 }); return imap.get(address); };
function imapPut(address, folder, raw, flags = []) {
  const box = imapBox(address);
  box.folders[folder].push({ uid: box.next++, flags: [...flags], date: new Date(), raw });
  for (const client of idleClients) if (client.user === address && client.folder === folder) client.write(`* ${box.folders[folder].length} EXISTS`);
}
function deliverRaw(recipient, raw, from) {
  if (recipient.endsWith("@gmail.test")) gmailPut(recipient, raw, ["INBOX", "UNREAD"]);
  else if (recipient.endsWith("@contoso.test")) { const headers = headersOf(raw); outlookPut(recipient, { from: who(from), toRecipients: addresses(headers.to).map(who), subject: headers.subject ?? "", body: { contentType: "text", content: bodyText(raw) } }); }
  else imapPut(recipient, "INBOX", raw);
}

// --- HTTP: OAuth, Gmail, Graph, control -----------------------------------------------------------------------------
const json = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(body === undefined ? "" : JSON.stringify(body)); };
const readBody = (request) => new Promise((resolve) => { const chunks = []; request.on("data", (chunk) => chunks.push(chunk)); request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))); });
function caller(request, provider) {
  const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  const found = token && tokens.get(token);
  return found && !found.importScope && found.provider === provider && !revoked.has(`${provider} ${found.address}`) ? found.address : undefined;
}
/** Whether a bearer token is a service account's, for Gmail's delegates. */
const byService = (request) => Boolean(tokens.get(/^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1])?.service);
/** Whether a token is valid for an IMAP or SMTP user. */
const imapToken = (token, user) => { const found = tokens.get(token); return Boolean(found && (found.provider === "imap" || found.importScope) && found.address === user.toLowerCase() && !revoked.has(`${found.provider} ${found.address}`)); };
function authorize(provider, url, response) {
  if (url.searchParams.get("client_id") !== CLIENT_ID) return json(response, 400, { error: "invalid_client" });
  const code = randomBytes(16).toString("hex");
  const scope = url.searchParams.get("scope") ?? "";
  const importScope = ["https://mail.google.com/", "offline_access https://outlook.office.com/IMAP.AccessAsUser.All"].includes(scope) ? scope : undefined;
  const address = (importScope && url.searchParams.get("login_hint")) || next[provider];
  revoked.delete(`${provider} ${address}`);
  codes.set(code, { provider, address, importScope, challenge: url.searchParams.get("code_challenge"), redirect: url.searchParams.get("redirect_uri") });
  const back = new URL(url.searchParams.get("redirect_uri"));
  back.searchParams.set("code", code);
  back.searchParams.set("state", url.searchParams.get("state") ?? "");
  response.writeHead(302, { location: back.toString() });
  response.end();
}
/** A service account's signed assertion (RFC 7523), checked as Google does: its signature, issuer, audience, time and scope. */
function serviceGrant(form, response) {
  const [header, claims, signature] = String(form.get("assertion") ?? "").split(".");
  let said;
  try { said = { header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")), claims: JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) }; } catch { return json(response, 400, { error: "invalid_grant", error_description: "Invalid JWT." }); }
  const key = serviceAccounts.get(said.claims.iss);
  if (said.header.alg !== "RS256" || !key) return json(response, 400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
  if (!createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(key, Buffer.from(signature ?? "", "base64url"))) return json(response, 400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
  const at = Math.floor(Date.now() / 1000);
  if (!String(said.claims.aud).endsWith("/google/token") || !(said.claims.exp > at) || said.claims.exp - said.claims.iat > 3600) return json(response, 400, { error: "invalid_grant", error_description: "Invalid JWT: Token must be a short-lived token and in a reasonable timeframe." });
  if (!String(said.claims.scope).split(" ").includes("https://www.googleapis.com/auth/gmail.modify")) return json(response, 401, { error: "unauthorized_client", error_description: "Client is unauthorized to retrieve access tokens using this method." });
  if (!String(said.claims.sub ?? "").endsWith("@gmail.test")) return json(response, 400, { error: "invalid_grant", error_description: "Invalid email or User ID" });
  const access = randomBytes(16).toString("hex");
  tokens.set(access, { provider: "gmail", address: String(said.claims.sub).toLowerCase(), service: true });
  json(response, 200, { access_token: access, expires_in: 3600, token_type: "Bearer" });
}

async function token(provider, request, response) {
  const form = new URLSearchParams(await readBody(request));
  if (provider === "gmail" && form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer") return serviceGrant(form, response);
  if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return json(response, 401, { error: "invalid_client" });
  let address, importScope;
  if (form.get("grant_type") === "authorization_code") {
    const code = codes.get(form.get("code"));
    codes.delete(form.get("code"));
    const verified = code && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === code.challenge && code.redirect === form.get("redirect_uri");
    if (!verified || code.provider !== provider) return json(response, 400, { error: "invalid_grant" });
    address = code.address; importScope = code.importScope;
  } else if (form.get("grant_type") === "refresh_token") {
    const found = refreshes.get(form.get("refresh_token"));
    if (!found || found.provider !== provider || revoked.has(`${provider} ${found.address}`)) return json(response, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    stats.refreshCalls += 1;
    address = found.address; importScope = found.importScope;
  } else return json(response, 400, { error: "unsupported_grant_type" });
  if (importScope && provider === "microsoft" && form.get("scope") !== importScope) return json(response, 400, { error: "invalid_scope" });
  const access = randomBytes(16).toString("hex");
  const refresh = randomBytes(16).toString("hex");
  tokens.set(access, { provider, address, importScope });
  refreshes.set(refresh, { provider, address, importScope });
  json(response, 200, { access_token: access, refresh_token: refresh, expires_in: importScope ? importLifetime : 3600, token_type: "Bearer", ...(importScope && { scope: importScope }) });
}

/** Gmail exposes lazy MIME parts separately from the raw message or base64 contents. */
function gmailStructure(raw) {
  const headers = headersOf(raw);
  const contentType = headers["content-type"] ?? "text/plain";
  const mimeType = contentType.split(";")[0].trim();
  const boundary = /boundary="([^"]+)"/i.exec(contentType)?.[1];
  const body = bodyText(raw);
  const filename = /filename="([^"]+)"/i.exec(headers["content-disposition"] ?? "")?.[1] ?? "";
  const parts = boundary ? body.split("--" + boundary).slice(1, -1).map(part => gmailStructure(part.replace(/^\r?\n/, ""))) : undefined;
  return { mimeType, filename, headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
    ...(parts ? { parts } : { body: { size: headers["content-transfer-encoding"] === "base64" ? Buffer.from(body, "base64").length : Buffer.byteLength(body) } }) };
}

async function gmailApi(request, response, path, url, user) {
  const me = caller(request, "gmail");
  if (!me) return json(response, 401, { error: { code: 401, message: "Invalid Credentials" } });
  // Gmail answers only for the token's own mailbox, as "me" or by its address.
  if (user !== "me" && decodeURIComponent(user).toLowerCase() !== me) return json(response, 403, { error: { code: 403, message: `Delegation denied for ${me}` } });
  const delegate = /^\/settings\/delegates\/([^/]+)$/.exec(path);
  if (delegate) {
    if (!byService(request)) return json(response, 403, { error: { code: 403, message: "Access restricted to service accounts that have been delegated domain-wide authority" } });
    const status = delegates.get(me)?.get(decodeURIComponent(delegate[1]).toLowerCase());
    return status ? json(response, 200, { delegateEmail: decodeURIComponent(delegate[1]).toLowerCase(), verificationStatus: status }) : json(response, 404, { error: { code: 404, message: "Requested entity was not found." } });
  }
  const box = gmailBox(me);
  const view = (message, format) => ({
    id: message.id, threadId: message.threadId, labelIds: message.labelIds, internalDate: message.internalDate, snippet: bodyText(message.raw).slice(0, 100),
    ...(format === "raw" ? { raw: message.raw.toString("base64url") } : {}), ...((format === "metadata" || format === "full") ? { payload: gmailStructure(message.raw) } : {}),
  });
  if (path === "/profile") return json(response, 200, { emailAddress: me, messagesTotal: box.length });
  const labels = gmailLabels.get(me) ?? [];
  gmailLabels.set(me, labels);
  const counted = (id, name, type) => ({ id, name, type, messagesTotal: box.filter((message) => message.labelIds.includes(id)).length,
    messagesUnread: box.filter((message) => message.labelIds.includes(id) && message.labelIds.includes("UNREAD")).length });
  if (path === "/labels" && request.method === "GET") return json(response, 200, { labels: [...GMAIL_SYSTEM.map((id) => ({ id, name: id, type: "system" })), ...labels.map((label) => ({ ...label, type: "user" }))] });
  if (path === "/labels" && request.method === "POST") {
    const body = JSON.parse(await readBody(request));
    if (labels.some((label) => label.name.toLowerCase() === String(body.name).toLowerCase())) return json(response, 409, { error: { code: 409, message: "Label name exists or conflicts" } });
    const label = { id: `Label_${counter++}`, name: String(body.name) };
    labels.push(label);
    return json(response, 200, { ...label, type: "user" });
  }
  const oneLabel = /^\/labels\/([^/]+)$/.exec(path);
  if (oneLabel) {
    if (GMAIL_SYSTEM.includes(oneLabel[1]) && request.method === "GET") return json(response, 200, counted(oneLabel[1], oneLabel[1], "system"));
    const label = labels.find((entry) => entry.id === oneLabel[1]);
    if (!label) return json(response, 404, { error: { code: 404, message: "Requested entity was not found." } });
    if (request.method === "GET") return json(response, 200, counted(label.id, label.name, "user"));
    if (request.method === "PATCH") {
      const body = JSON.parse(await readBody(request));
      if (labels.some((entry) => entry !== label && entry.name.toLowerCase() === String(body.name).toLowerCase())) return json(response, 409, { error: { code: 409, message: "Label name exists or conflicts" } });
      label.name = String(body.name);
      return json(response, 200, counted(label.id, label.name, "user"));
    }
    if (request.method === "DELETE") {
      labels.splice(labels.indexOf(label), 1);
      for (const message of box) message.labelIds = message.labelIds.filter((id) => id !== label.id);
      return json(response, 204);
    }
  }
  const toTrash = /^\/messages\/([^/]+)\/(trash|untrash)$/.exec(path);
  if (toTrash && request.method === "POST") {
    const message = box.find((entry) => entry.id === toTrash[1]);
    if (!message) return json(response, 404, { error: { code: 404 } });
    message.labelIds = toTrash[2] === "trash" ? [...new Set([...message.labelIds.filter((id) => id !== "INBOX"), "TRASH"])] : message.labelIds.filter((id) => id !== "TRASH");
    return json(response, 200, view(message, "minimal"));
  }
  if (path === "/drafts" && request.method === "GET") {
    return json(response, 200, { drafts: box.filter((message) => message.draftId).map((message) => ({ id: message.draftId, message: { id: message.id, threadId: message.threadId } })) });
  }
  const oneDraft = /^\/drafts(?:\/([^/]+))?$/.exec(path);
  if (oneDraft && (request.method === "POST" || request.method === "PUT")) {
    const body = JSON.parse(await readBody(request));
    const before = oneDraft[1] && box.find((message) => message.draftId === oneDraft[1]);
    if (oneDraft[1] && !before) return json(response, 404, { error: { code: 404 } });
    if (before) box.splice(box.indexOf(before), 1);
    const message = gmailPut(me, Buffer.from(body.message.raw, "base64url"), ["DRAFT"], body.message.threadId);
    message.draftId = before ? before.draftId : newId("r");
    return json(response, 200, { id: message.draftId, message: { id: message.id, threadId: message.threadId, labelIds: message.labelIds } });
  }
  if (oneDraft && oneDraft[1] && request.method === "DELETE") {
    const draft = box.find((message) => message.draftId === oneDraft[1]);
    if (!draft) return json(response, 404, { error: { code: 404 } });
    box.splice(box.indexOf(draft), 1);
    return json(response, 204);
  }
  if (path === "/messages" && request.method === "GET") {
    stats.gmailLists++;
    const q = url.searchParams.get("q") ?? "";
    const label = url.searchParams.get("labelIds");
    const found = box.filter((message) => gmailMatches(message, q) && (q.includes("in:drafts") || !message.labelIds.includes("DRAFT")) && (q.includes("in:trash") || !message.labelIds.includes("TRASH"))
      && (!label || message.labelIds.includes(label))).sort((left, right) => Number(right.internalDate) - Number(left.internalDate));
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const size = Number(url.searchParams.get("maxResults") ?? 100);
    const page = found.slice(start, start + size);
    for (const message of page) {
      if (message.removeAfterList) box.splice(box.indexOf(message), 1);
    }
    return json(response, 200, { messages: page.map((message) => ({ id: message.id, threadId: message.threadId })), resultSizeEstimate: found.length, ...(start + size < found.length ? { nextPageToken: String(start + size) } : {}) });
  }
  if (path === "/messages/send" && request.method === "POST") {
    const body = JSON.parse(await readBody(request));
    const raw = Buffer.from(body.raw, "base64url");
    const all = headersOf(raw);
    const sent = gmailPut(me, raw, ["SENT"], body.threadId);
    // Gmail takes the Bcc header off what it delivers.
    const delivered = Buffer.from(raw.toString("utf8").replace(/^Bcc:.*\r\n/im, ""));
    for (const recipient of [...addresses(all.to), ...addresses(all.cc), ...addresses(all.bcc)]) deliverRaw(recipient, delivered, me);
    return json(response, 200, { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds });
  }
  const modify = /^\/messages\/([^/]+)\/modify$/.exec(path);
  if (modify && request.method === "POST") {
    const message = box.find(entry => entry.id === modify[1]);
    if (!message) return json(response, 404, { error: { code: 404 } });
    const body = JSON.parse(await readBody(request));
    message.labelIds = [...new Set([...message.labelIds.filter(label => !(body.removeLabelIds ?? []).includes(label)), ...(body.addLabelIds ?? [])])];
    return json(response, 200, view(message, "minimal"));
  }
  if (path === "/messages/batchModify" && request.method === "POST") {
    const body = JSON.parse(await readBody(request));
    for (const message of box.filter((entry) => body.ids.includes(entry.id))) {
      message.labelIds = [...new Set([...message.labelIds.filter((label) => !(body.removeLabelIds ?? []).includes(label)), ...(body.addLabelIds ?? [])])];
    }
    return json(response, 204);
  }
  const one = /^\/messages\/([^/]+)$/.exec(path);
  if (one) {
    stats.gmailMessageReads++;
    const message = box.find((entry) => entry.id === one[1]);
    return message ? json(response, 200, view(message, url.searchParams.get("format") ?? "full")) : json(response, 404, { error: { code: 404, message: "Requested entity was not found." } });
  }
  const thread = /^\/threads\/([^/]+)$/.exec(path);
  if (thread) {
    const messages = box.filter((entry) => entry.threadId === thread[1]);
    return messages.length ? json(response, 200, { id: thread[1], messages: messages.map((message) => view(message, url.searchParams.get("format") ?? "full")) }) : json(response, 404, { error: { code: 404 } });
  }
  json(response, 404, { error: { code: 404, message: `No ${path}` } });
}

async function graphApi(request, response, path, url) {
  const me = caller(request, "microsoft");
  if (!me) return json(response, 401, { error: { code: "InvalidAuthenticationToken", message: "Access token has expired or is not yet valid." } });
  if (path === "/v1.0/me" && request.method === "GET") return json(response, 200, { mail: me, userPrincipalName: me, displayName: me.split("@")[0].replace(/^./, (first) => first.toUpperCase()) });
  const scoped = /^\/v1\.0\/(?:me|users\/([^/]+))(\/.*)$/.exec(path);
  if (!scoped) return json(response, 404, { error: { code: "NotFound" } });
  const mailbox = scoped[1] ? decodeURIComponent(scoped[1]).toLowerCase() : me;
  const rest = scoped[2];
  if (mailbox !== me && !SHARED[mailbox]?.readers.includes(me)) return json(response, 403, { error: { code: "ErrorAccessDenied", message: "Access is denied. Check credentials and try again." } });
  const box = outlookBox(mailbox);
  const folderOf = (name) => ({ inbox: "inbox", sentitems: "sentitems", drafts: "drafts", deleteditems: "deleteditems", archive: "archive" })[name];
  const folder = /^\/mailFolders\/([a-z]+)$/.exec(rest);
  if (folder && folderOf(folder[1])) {
    const inside = box.filter((message) => message.parentFolderId === folderId(mailbox, folderOf(folder[1])));
    return json(response, 200, { id: folderId(mailbox, folderOf(folder[1])), displayName: folder[1], totalItemCount: inside.length, unreadItemCount: inside.filter((message) => message.isRead === false).length });
  }
  const list = /^\/(?:mailFolders\/([a-z]+)\/)?messages$/.exec(rest);
  if (list && request.method === "GET") {
    let found = box.filter((message) => !list[1] || message.parentFolderId === folderId(mailbox, folderOf(list[1])));
    const filter = url.searchParams.get("$filter") ?? "";
    const conversation = /conversationId eq '([^']+)'/.exec(filter);
    if (conversation) found = found.filter((message) => message.conversationId === conversation[1]);
    const internet = /internetMessageId eq '([^']+)'/.exec(filter);
    if (internet) found = found.filter((message) => message.internetMessageId === internet[1]);
    const property = /ep\/value eq '([^']+)'/.exec(filter);
    if (property) found = found.filter((message) => Object.values(message.props).includes(property[1]));
    const search = url.searchParams.get("$search");
    if (search) found = found.filter((message) => kqlMatches(message, search.replace(/^"|"$/g, "")));
    found.sort((left, right) => right.receivedDateTime.localeCompare(left.receivedDateTime));
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const top = Number(url.searchParams.get("$top") ?? 10);
    return json(response, 200, { value: found.slice(skip, skip + top).map(message => ({ ...shown(message),
      ...(url.searchParams.get("$expand")?.includes("attachments") ? { attachments: message.attachments.map(({ contentBytes: _bytes, ...file }) => file) } : {}) })), ...(url.searchParams.get("$count") ? { "@odata.count": found.length } : {}) });
  }
  if (list && request.method === "POST" && !list[1]) {
    const body = JSON.parse(await readBody(request));
    const props = Object.fromEntries((body.singleValueExtendedProperties ?? []).map((entry) => [entry.id, entry.value]));
    const draft = outlookPut(mailbox, {
      from: body.from ?? who(mailbox), toRecipients: body.toRecipients ?? [], ccRecipients: body.ccRecipients ?? [], bccRecipients: body.bccRecipients ?? [], internetMessageHeaders: body.internetMessageHeaders, subject: body.subject ?? "",
      body: { contentType: (body.body?.contentType ?? "text").toLowerCase(), content: body.body?.content ?? "" }, props,
    }, "drafts");
    return json(response, 201, shown(draft));
  }
  const action = /^\/messages\/([^/]+)(?:\/(createReply|send|attachments|move|\$value)(?:\/([^/]+))?)?$/.exec(rest);
  const message = action && box.find((entry) => entry.id === action[1]);
  if (!action || !message) return json(response, 404, { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } });
  if (!action[2]) {
    if (request.method === "GET") return json(response, 200, shown(message));
    if (request.method === "DELETE") { box.splice(box.indexOf(message), 1); return json(response, 204); }
    if (request.method === "PATCH") {
      const body = JSON.parse(await readBody(request));
      if (body.singleValueExtendedProperties) message.props = Object.fromEntries(body.singleValueExtendedProperties.map((entry) => [entry.id, entry.value]));
      for (const key of ["isRead", "flag", "subject", "toRecipients", "ccRecipients", "bccRecipients", "from"]) if (body[key] !== undefined) message[key] = body[key];
      if (body.body) message.body = { contentType: body.body.contentType.toLowerCase(), content: body.body.content };
      return json(response, 200, shown(message));
    }
  }
  if (action[2] === "$value" && request.method === "GET") {
    // The message in its MIME form (E4), written from the record.
    const raw = rawMessage({ from: addressOf(message.from), to: (message.toRecipients ?? []).map(addressOf), subject: message.subject ?? "", text: message.body?.content ?? "",
      messageId: (message.internetMessageId ?? `${message.id}@stand-in.test`).replace(/^<|>$/g, ""), date: new Date(message.receivedDateTime ?? Date.now()) });
    response.writeHead(200, { "content-type": "message/rfc822" });
    return response.end(raw);
  }
  if (action[2] === "move" && request.method === "POST") {
    // Graph moves a message to a folder by its id or well-known name, and answers it as it is there now.
    const body = JSON.parse(await readBody(request));
    const target = folderOf(String(body.destinationId)) ?? String(body.destinationId).split(":").pop();
    message.parentFolderId = folderId(mailbox, target);
    return json(response, 201, shown(message));
  }
  if (action[2] === "createReply" && request.method === "POST") {
    const draft = outlookPut(mailbox, { from: who(mailbox), toRecipients: [message.from], subject: `RE: ${message.subject}`, conversationId: message.conversationId }, "drafts");
    return json(response, 201, shown(draft));
  }
  if (action[2] === "attachments") {
    if (request.method === "POST") {
      const body = JSON.parse(await readBody(request));
      const file = { id: newId("f"), name: body.name, contentType: body.contentType, size: Buffer.from(body.contentBytes, "base64").length, contentBytes: body.contentBytes };
      message.attachments.push(file);
      return json(response, 201, file);
    }
    if (action[3]) { const file = message.attachments.find((entry) => entry.id === action[3]); return file ? json(response, 200, file) : json(response, 404, { error: { code: "ErrorItemNotFound" } }); }
    return json(response, 200, { value: message.attachments.map(({ contentBytes: _bytes, ...file }) => file) });
  }
  if (action[2] === "send" && request.method === "POST") {
    if (mailbox !== me && !SHARED[mailbox]?.senders.includes(me)) return json(response, 403, { error: { code: "ErrorSendAsDenied", message: `The user account which was used to submit this request does not have the right to send mail on behalf of the specified sending account.` } });
    message.isDraft = false;
    message.isRead = true;
    message.parentFolderId = folderId(mailbox, "sentitems");
    message.receivedDateTime = new Date().toISOString();
    outlookDeliver(message, mailbox);
    return json(response, 202);
  }
  json(response, 405, { error: { code: "NotSupported" } });
}

const http = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://stand-in");
    const path = url.pathname;
    if (path === "/google/authorize") return authorize("gmail", url, response);
    if (path === "/google/token" && request.method === "POST") return await token("gmail", request, response);
    if (path === "/google/revoke" && request.method === "POST") {
      const form = new URLSearchParams(await readBody(request));
      const given = form.get("token") ?? url.searchParams.get("token") ?? "";
      stats.revokeCalls += 1;
      if (given) {
        stats.revokedTokens.push(given);
        const entry = refreshes.get(given) ?? tokens.get(given);
        if (entry) revoked.add(`${entry.provider} ${entry.address}`);
        tokens.delete(given);
        refreshes.delete(given);
      }
      return json(response, 200, { revoked: true });
    }
    const micro = /^\/microsoft\/[^/]+\/oauth2\/v2\.0\/(authorize|token)$/.exec(path);
    if (micro?.[1] === "authorize") return authorize("microsoft", url, response);
    if (micro?.[1] === "token" && request.method === "POST") return await token("microsoft", request, response);
    const users = /^\/gmail\/v1\/users\/([^/]+)(\/.*)?$/.exec(path);
    if (users) return await gmailApi(request, response, users[2] ?? "", url, users[1]);
    if (path === "/imap-oauth/authorize") return authorize("imap", url, response);
    if (path === "/imap-oauth/token" && request.method === "POST") return await token("imap", request, response);
    if (path === "/control/service-account" && request.method === "POST") { const body = JSON.parse(await readBody(request)); serviceAccounts.set(body.clientEmail, body.publicKey); return json(response, 200, { registered: true }); }
    if (path === "/control/delegate" && request.method === "POST") {
      const body = JSON.parse(await readBody(request));
      if (!delegates.has(body.delegator)) delegates.set(body.delegator, new Map());
      if (body.status) delegates.get(body.delegator).set(body.delegate, body.status); else delegates.get(body.delegator).delete(body.delegate);
      return json(response, 200, { delegated: body.status ?? null });
    }
    if (path.startsWith("/v1.0/")) return await graphApi(request, response, path, url);
    if (path === "/control/imap-idle" && request.method === "POST") { const body = JSON.parse(await readBody(request)); idleEnabled = body.enabled; return json(response, 200, { listening: idleClients.size }); }
    if (path === "/control/next" && request.method === "POST") { const body = JSON.parse(await readBody(request)); next[body.provider] = body.address; return json(response, 200, next); }
    if (path === "/control/import-lifetime" && request.method === "POST") { importLifetime = Number(JSON.parse(await readBody(request)).seconds); return json(response, 200, { seconds: importLifetime }); }
    if (path === "/control/revoke" && request.method === "POST") { const body = JSON.parse(await readBody(request)); revoked.add(`${body.provider} ${body.address}`); return json(response, 200, { revoked: true }); }
    if (path === "/control/expire" && request.method === "POST") {
      const body = JSON.parse(await readBody(request));
      let expired = 0;
      for (const [key, entry] of tokens.entries()) {
        if (entry.provider === body.provider && entry.address === String(body.address).toLowerCase()) {
          tokens.delete(key);
          expired += 1;
        }
      }
      return json(response, 200, { expired });
    }
    if (path === "/control/stats" && request.method === "GET") return json(response, 200, { gmailLists: stats.gmailLists, gmailMessageReads: stats.gmailMessageReads, refreshCalls: stats.refreshCalls, revokeCalls: stats.revokeCalls, revokedCount: stats.revokedTokens.length });
    if (path === "/control/deliver" && request.method === "POST") {
      const body = JSON.parse(await readBody(request));
      const raw = body.raw ? Buffer.from(body.raw, "base64") : rawMessage({ from: body.from, to: [body.to], subject: body.subject, text: body.text, file: body.file });
      if (body.provider === "gmail") {
        const message = gmailPut(body.to, raw, ["INBOX", "UNREAD"]);
        if (body.removeAfterList) message.removeAfterList = true;
        if (body.receivedAt !== undefined) message.internalDate = String(body.receivedAt);
      } else if (body.provider === "microsoft") outlookPut(body.to, { from: who(body.from), toRecipients: [who(body.to)], subject: body.subject, body: { contentType: "text", content: body.text }, attachments: body.attachments ?? [] });
      else imapPut(body.to, "INBOX", raw);
      return json(response, 200, { delivered: true });
    }
    if (path === "/control/mailbox" && request.method === "GET") {
      const address = url.searchParams.get("address");
      const provider = url.searchParams.get("provider");
      const found = provider === "gmail" ? gmailBox(address).map((message) => ({ labels: message.labelIds, ...headersOf(message.raw) }))
        : provider === "microsoft" ? outlookBox(address).map((message) => ({ folder: message.parentFolderId.split(":")[1], subject: message.subject, from: message.from?.emailAddress.address }))
          : Object.entries(imapBox(address).folders).flatMap(([folder, list]) => list.map((message) => ({ folder, ...headersOf(message.raw) })));
      return json(response, 200, found);
    }
    json(response, 404, { error: "not found" });
  } catch (error) {
    json(response, 500, { error: String(error) });
  }
});

// --- IMAP -----------------------------------------------------------------------------------------------------------
const quote = (value) => `"${String(value).replace(/[\\"]/g, "\\$&")}"`;
/** Reads the arguments of a command line: atoms, quoted strings, literals already taken in, parenthesized lists. */
function args(text, literals) {
  const found = [];
  let at = 0;
  while (at < text.length) {
    if (text[at] === " ") { at++; continue; }
    if (text[at] === "\"") { let value = ""; at++; while (text[at] !== "\"") { if (text[at] === "\\") at++; value += text[at++]; } at++; found.push(value); continue; }
    if (text[at] === "\u0000") { const end = text.indexOf("\u0000", at + 1); found.push(literals[Number(text.slice(at + 1, end))]); at = end + 1; continue; }
    if (text[at] === "(") { const end = text.indexOf(")", at); found.push(text.slice(at + 1, end)); at = end + 1; continue; }
    let end = at;
    while (end < text.length && text[end] !== " ") end++;
    found.push(text.slice(at, end));
    at = end;
  }
  return found;
}
const imapDate = (date) => { const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]; return `${String(date.getUTCDate()).padStart(2, "0")}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()} ${date.toISOString().slice(11, 19)} +0000`; };
const searchDay = (value) => Date.parse(`${value} 00:00:00 GMT`);
function imapMatch(message, criteria) {
  const headers = headersOf(message.raw);
  const text = message.raw.toString("utf8").toLowerCase();
  for (let index = 0; index < criteria.length; index++) {
    const key = String(criteria[index]).toUpperCase();
    const value = () => String(criteria[++index]).toLowerCase();
    if (key === "ALL" || key === "CHARSET") { if (key === "CHARSET") index++; continue; }
    if (key === "NOT") { if (String(criteria[++index]).toUpperCase() === "DELETED" && message.flags.includes("\\Deleted")) return false; continue; }
    if (key === "FROM" && !(headers.from ?? "").toLowerCase().includes(value())) return false;
    if (key === "TO" && !(headers.to ?? "").toLowerCase().includes(value())) return false;
    if (key === "SUBJECT" && !(headers.subject ?? "").toLowerCase().includes(value())) return false;
    if (key === "BODY" && !bodyText(message.raw).toLowerCase().includes(value())) return false;
    if (key === "TEXT" && !text.includes(value())) return false;
    if (key === "SINCE" && message.date.getTime() < searchDay(value())) return false;
    if (key === "BEFORE" && message.date.getTime() >= searchDay(value())) return false;
    if (key === "HEADER") { const name = value(); const wanted = value(); if (!(headers[name] ?? "").toLowerCase().includes(wanted)) return false; }
  }
  return true;
}
function fetchItems(message, items) {
  const parts = [`UID ${message.uid}`];
  const literals = [];
  if (/FLAGS/i.test(items)) parts.push(`FLAGS (${message.flags.join(" ")})`);
  if (/INTERNALDATE/i.test(items)) parts.push(`INTERNALDATE "${imapDate(message.date)}"`);
  if (/BODYSTRUCTURE/i.test(items)) {
    const disposition = /^Content-Disposition: attachment; ([^\r\n]*)/im.exec(message.raw.toString("utf8"))?.[1];
    const parameters = [...(disposition ?? "").matchAll(/(?:^|;)\s*([\w*]+)=(?:"([^"]*)"|([^;\s]+))/g)]
      .flatMap(match => [match[1].toUpperCase(), match[2] ?? match[3]]).map(value => JSON.stringify(value)).join(" ");
    parts.push(disposition ? `BODYSTRUCTURE (("TEXT" "PLAIN" NIL NIL NIL "7BIT" 10 1)("TEXT" "PLAIN" NIL NIL NIL "BASE64" 10 1 NIL ("ATTACHMENT" (${parameters}))) "MIXED")`
      : `BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 10 1)`);
  }
  const partial = /BODY\.PEEK\[\]<0\.(\d+)>/i.exec(items);
  if (partial) { literals.push(message.raw.subarray(0, Number(partial[1]))); parts.push(`BODY[]<0> {${literals[0].length}}`); }
  else if (/BODY\.PEEK\[\]/i.test(items)) { literals.push(message.raw); parts.push(`BODY[] {${message.raw.length}}`); }
  return { parts, literals };
}

const imapServer = createTcp((socket) => {
  let user;
  let folder, idle;
  socket.on("close", () => idleClients.delete(idle));
  let buffer = Buffer.alloc(0);
  let pending; // { line, literals, need }
  const write = (text) => socket.write(`${text}\r\n`);
  socket.on("error", () => undefined);
  write("* OK IMAP4rev1 stand-in ready");
  let authenticating; // { tag, mechanism, failed? } while AUTHENTICATE waits for the client's messages
  /** The client's answer to AUTHENTICATE's continuation: its first message, or its answer to the error challenge. */
  const authenticate = (line) => {
    const { tag, mechanism, failed } = authenticating;
    if (failed) { authenticating = undefined; return write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (failure)`); }
    const text = Buffer.from(line, "base64").toString("utf8");
    const name = mechanism === "OAUTHBEARER" ? /^n,a=([^,]*),/.exec(text)?.[1]?.replace(/=2C/g, ",").replace(/=3D/g, "=") : /^user=([^\u0001]*)\u0001/.exec(text)?.[1];
    const token = /auth=Bearer ([^\u0001]+)\u0001/.exec(text)?.[1];
    if (name && token && imapToken(token, name)) { user = name.toLowerCase(); authenticating = undefined; return write(`${tag} OK AUTHENTICATE completed`); }
    authenticating.failed = true;
    write(`+ ${Buffer.from(JSON.stringify({ status: "invalid_token", schemes: "bearer", scope: "imap" })).toString("base64")}`);
  };
  const handle = (line, literals) => {
    const [tag, rawCommand, ...rest] = line.split(" ");
    let command = (rawCommand ?? "").toUpperCase();
    let restText = rest.join(" ");
    const uid = command === "UID";
    if (uid) { command = rest[0].toUpperCase(); restText = rest.slice(1).join(" "); }
    const list = args(restText, literals);
    const box = user && imapBox(user);
    switch (command) {
      case "CAPABILITY": write(`* CAPABILITY IMAP4rev1 SPECIAL-USE UIDPLUS MOVE${idleEnabled ? " IDLE" : ""} AUTH=PLAIN AUTH=OAUTHBEARER AUTH=XOAUTH2`); return write(`${tag} OK CAPABILITY done`);
      case "AUTHENTICATE": {
        const mechanism = String(list[0]).toUpperCase();
        if (!["OAUTHBEARER", "XOAUTH2"].includes(mechanism)) return write(`${tag} NO [CANNOT] Unsupported mechanism`);
        authenticating = { tag, mechanism };
        return write("+ ");
      }
      case "NOOP": return write(`${tag} OK NOOP done`);
      case "LOGIN": {
        const [name, password] = list.map(String);
        if (IMAP_USERS[name.toLowerCase()] !== password) return write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (failure)`);
        user = name.toLowerCase();
        return write(`${tag} OK LOGIN completed`);
      }
      case "LOGOUT": write("* BYE logging out"); write(`${tag} OK LOGOUT completed`); return socket.end();
    }
    if (!user) return write(`${tag} BAD Sign in first`);
    switch (command) {
      case "IDLE":
        if (!idleEnabled) return write(`${tag} BAD no IDLE`);
        idle = { tag, user, folder, write }; idleClients.add(idle);
        return write("+ idling");
      case "STATUS": {
        const messages = box.folders[String(list[0])];
        if (!messages) return write(`${tag} NO no folder`);
        write(`* STATUS "${list[0]}" (MESSAGES ${messages.length} UNSEEN ${messages.filter(m => !m.flags.includes("\\Seen")).length})`);
        return write(`${tag} OK status`);
      }
      case "MOVE": {
        const uids = String(list[0]).split(",").map(Number), target = String(list[1]);
        if (!uid || !box.folders[target]) return write(`${tag} NO invalid move`);
        for (const message of box.folders[folder].filter(entry => uids.includes(entry.uid))) imapPut(user, target, message.raw, message.flags);
        box.folders[folder] = box.folders[folder].filter(entry => !uids.includes(entry.uid));
        return write(`${tag} OK MOVE completed`);
      }
      case "EXPUNGE": {
        if (!uid) return write(`${tag} BAD expected UID`);
        box.folders[folder] = box.folders[folder].filter(message => message.uid !== Number(list[0]) || !message.flags.includes("\\Deleted"));
        return write(`${tag} OK expunged`);
      }
      case "LIST":
        write('* LIST (\\HasNoChildren) "/" "INBOX"'); write('* LIST (\\HasNoChildren \\Sent) "/" "Sent"'); write('* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"');
        write('* LIST (\\Archive) "/" "Archive"'); write('* LIST (\\Trash) "/" "Trash"');
        return write(`${tag} OK LIST completed`);
      case "SELECT": case "EXAMINE": {
        const name = String(list[0]);
        const wanted = Object.keys(box.folders).find((entry) => entry.toUpperCase() === name.toUpperCase());
        if (!wanted) return write(`${tag} NO No such folder`);
        folder = wanted;
        write(`* ${box.folders[folder].length} EXISTS`); write("* OK [UIDVALIDITY 7] UIDs valid");
        return write(`${tag} OK [READ-WRITE] SELECT completed`);
      }
      case "SEARCH": {
        const found = box.folders[folder].filter((message) => imapMatch(message, list)).map((message) => message.uid);
        write(`* SEARCH${found.length ? ` ${found.join(" ")}` : ""}`);
        return write(`${tag} OK SEARCH completed`);
      }
      case "FETCH": {
        const uids = String(list[0]).split(",").map(Number);
        const items = restText.slice(String(list[0]).length + 1);
        box.folders[folder].forEach((message, index) => {
          if (!uids.includes(message.uid)) return;
          const { parts, literals: bodies } = fetchItems(message, items);
          const text = `* ${index + 1} FETCH (${parts.join(" ")})`;
          if (!bodies.length) return write(text);
          // The literal's bytes follow its {n}, then the line goes on with the closing parenthesis.
          const at = text.lastIndexOf("}") + 1;
          socket.write(`${text.slice(0, at)}\r\n`);
          socket.write(bodies[0]);
          write(text.slice(at));
        });
        return write(`${tag} OK FETCH completed`);
      }
      case "STORE": {
        const uids = String(list[0]).split(",").map(Number);
        const add = String(list[1]).startsWith("+");
        const flags = String(list[2]).split(" ").filter(Boolean);
        for (const message of box.folders[folder].filter((entry) => uids.includes(entry.uid))) {
          message.flags = add ? [...new Set([...message.flags, ...flags])] : message.flags.filter((flag) => !flags.includes(flag));
        }
        return write(`${tag} OK STORE completed`);
      }
      case "APPEND": {
        const name = String(list[0]);
        const wanted = Object.keys(box.folders).find((entry) => entry.toUpperCase() === name.toUpperCase());
        if (!wanted) return write(`${tag} NO [TRYCREATE] No such folder`);
        imapPut(user, wanted, literals[0], String(list[1]).split(" ").filter(Boolean));
        return write(`${tag} OK APPEND completed`);
      }
    }
    write(`${tag} BAD Unknown command ${command}`);
  };
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (pending?.need !== undefined) {
        if (buffer.length < pending.need) return;
        pending.literals.push(buffer.subarray(0, pending.need));
        pending.line += `\u0000${pending.literals.length - 1}\u0000`;
        buffer = buffer.subarray(pending.need);
        pending.need = undefined;
      }
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const piece = buffer.subarray(0, end).toString("utf8");
      buffer = buffer.subarray(end + 2);
      if (idle && piece === "DONE") { idleClients.delete(idle); write(`${idle.tag} OK idle done`); idle = undefined; continue; }
      if (authenticating && !pending) { authenticate(piece); continue; }
      pending ??= { line: "", literals: [] };
      const literal = /\{(\d+)\}$/.exec(piece);
      if (literal) {
        pending.line += piece.slice(0, literal.index);
        pending.need = Number(literal[1]);
        write("+ Ready for literal data");
        continue;
      }
      pending.line += piece;
      const { line, literals } = pending;
      pending = undefined;
      handle(line, literals);
    }
  });
});

// --- SMTP -----------------------------------------------------------------------------------------------------------
const smtpServer = createTcp((socket) => {
  let user;
  let from;
  let recipients = [];
  let data;
  let buffer = "";
  let login; // the steps of AUTH LOGIN
  let refusedToken = false; // AUTH XOAUTH2's error challenge, waiting for the client's empty answer
  const write = (text) => socket.write(`${text}\r\n`);
  socket.on("error", () => undefined);
  write("220 stand-in ESMTP ready");
  socket.on("data", (chunk) => {
    buffer += chunk.toString("latin1");
    let end;
    while ((end = buffer.indexOf("\r\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (data !== undefined) {
        if (line === ".") {
          const raw = Buffer.from(data.join("\r\n"), "latin1");
          for (const recipient of recipients) deliverRaw(recipient, raw, from);
          data = undefined;
          recipients = [];
          write("250 2.0.0 Ok: queued");
        } else data.push(line.startsWith("..") ? line.slice(1) : line);
        continue;
      }
      if (refusedToken) { refusedToken = false; write("535 5.7.8 Username and Password not accepted"); continue; }
      if (login) {
        const value = Buffer.from(line, "base64").toString("utf8");
        if (login.step === "user") { login = { step: "password", name: value }; write("334 UGFzc3dvcmQ6"); continue; }
        const ok = IMAP_USERS[login.name.toLowerCase()] === value;
        user = ok ? login.name.toLowerCase() : undefined;
        login = undefined;
        write(ok ? "235 2.7.0 Authentication successful" : "535 5.7.8 Authentication credentials invalid");
        continue;
      }
      const [verb, ...rest] = line.split(" ");
      switch (verb.toUpperCase()) {
        case "EHLO": socket.write("250-stand-in\r\n250-AUTH PLAIN LOGIN XOAUTH2\r\n250 8BITMIME\r\n"); break;
        case "HELO": write("250 stand-in"); break;
        case "AUTH": {
          if (rest[0]?.toUpperCase() === "LOGIN") { login = { step: "user" }; write("334 VXNlcm5hbWU6"); break; }
          if (rest[0]?.toUpperCase() === "XOAUTH2") {
            const text = Buffer.from(rest[1] ?? "", "base64").toString("utf8");
            const name = /^user=([^\u0001]*)\u0001/.exec(text)?.[1];
            const token = /auth=Bearer ([^\u0001]+)\u0001/.exec(text)?.[1];
            if (name && token && imapToken(token, name)) { user = name.toLowerCase(); write("235 2.7.0 Accepted"); break; }
            refusedToken = true;
            write(`334 ${Buffer.from(JSON.stringify({ status: "400", schemes: "Bearer", scope: "https://mail.google.com/" })).toString("base64")}`);
            break;
          }
          const [, name, password] = Buffer.from(rest[1] ?? "", "base64").toString("utf8").split("\u0000");
          const ok = name && IMAP_USERS[name.toLowerCase()] === password;
          user = ok ? name.toLowerCase() : undefined;
          write(ok ? "235 2.7.0 Authentication successful" : "535 5.7.8 Authentication credentials invalid");
          break;
        }
        case "MAIL": if (!user) { write("530 5.7.0 Authentication required"); break; } from = /<([^>]*)>/.exec(line)?.[1].toLowerCase(); write(from === user ? "250 2.1.0 Ok" : "553 5.7.1 Sender address rejected: not owned by user"); break;
        case "RCPT": {
          const to = /<([^>]*)>/.exec(line)?.[1].toLowerCase() ?? "";
          if (to.endsWith("@refused.test")) { write("550 5.1.1 Recipient address rejected: User unknown"); break; }
          recipients.push(to);
          write("250 2.1.5 Ok");
          break;
        }
        case "DATA": if (!recipients.length) { write("554 5.5.1 No valid recipients"); break; } data = []; write("354 End data with <CR><LF>.<CR><LF>"); break;
        case "RSET": recipients = []; from = undefined; write("250 2.0.0 Ok"); break;
        case "QUIT": write("221 2.0.0 Bye"); socket.end(); break;
        default: write("502 5.5.2 Command not recognized");
      }
    }
  });
});

const port = Number(process.env.PORT ?? 0);
http.listen(port, "127.0.0.1", () => imapServer.listen(0, "127.0.0.1", () => smtpServer.listen(0, "127.0.0.1", () => {
  const ports = { http: `http://127.0.0.1:${http.address().port}`, imap: imapServer.address().port, smtp: smtpServer.address().port };
  process.stdout.write(`Mail providers stand-in ${JSON.stringify(ports)}\n`);
})));
