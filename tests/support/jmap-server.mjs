#!/usr/bin/env node
// A small stand-in for Stalwart (decision 0027), enough for Mail's tests: JMAP's session and core, mail and submission
// methods (RFC 8620, RFC 8621), and the few `x:` management objects of Stalwart 1.x the workspace uses (domains, user
// accounts with a password, network listeners and the RCPT stage's relaying rule). It is not a mail server: messages
// are records in memory, delivered at once to the local recipients, and nothing leaves the process.
//
// It is started as Stalwart is: `jmap-server.mjs --config <config.json>`, where the file names a SQLite path that the
// stand-in uses, with `.stand-in.json` added, to keep its state across restarts. With STALWART_RECOVERY_MODE it serves
// on STALWART_RECOVERY_MODE_BIND:STALWART_RECOVERY_MODE_PORT; otherwise on the HTTP listener it was given. As Stalwart
// does, STALWART_RECOVERY_ADMIN=user:secret is an administrator in either mode, and `<account>%<user>` with that secret
// acts as the account (a master login).
//
// Started without --config it keeps its state in memory and listens on 127.0.0.1:$PORT; JMAP_SEED=1 makes the
// demonstration domain with Alice and Bob and turns relaying off, as `open-workspace add mail --test` does.
// The first line it prints is `JMAP stand-in at <address>`.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const configAt = args.indexOf("--config");
const configPath = configAt >= 0 ? args[configAt + 1] : args.find((arg) => arg.startsWith("--config="))?.slice("--config=".length);
const statePath = configPath ? `${JSON.parse(readFileSync(configPath, "utf8")).path}.stand-in.json` : undefined;
const recovery = /^(1|true)$/i.test(process.env.STALWART_RECOVERY_MODE ?? "");
const [adminUser, adminSecret] = (process.env.STALWART_RECOVERY_ADMIN ?? "admin:stand-in-secret").split(":");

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
function addAccount(name, domainId, secret) {
  const domain = state.domains.find((entry) => entry.id === domainId);
  if (!domain) return undefined;
  const account = { id: id("a"), name: name.toLowerCase(), domainId, emailAddress: `${name.toLowerCase()}@${domain.name}`, secret, emails: [] };
  state.accounts.push(account);
  return account;
}
if (process.env.JMAP_SEED === "1" && !state.domains.length) {
  const domain = addDomain("openworkspace.test");
  addAccount("alice", domain.id, "alice-secret");
  addAccount("bob", domain.id, "bob-secret");
  state.relay = "false";
}

const accountByAddress = (address) => state.accounts.find((entry) => entry.emailAddress === String(address).toLowerCase());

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
    if (master !== adminUser || secret !== adminSecret) return undefined;
    const account = accountByAddress(as);
    return account ? { account } : undefined;
  }
  if (login === adminUser && secret === adminSecret) return { admin: true };
  const account = accountByAddress(login);
  return account && account.secret === secret ? { account } : undefined;
}

const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const STALWART = "urn:stalwart:jmap";

function session(who) {
  const accounts = who.account ? { [who.account.id]: { name: who.account.emailAddress, isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } } : {};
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

const MAILBOXES = [{ id: "inbox", name: "Inbox", role: "inbox" }, { id: "drafts", name: "Drafts", role: "drafts" }, { id: "sent", name: "Sent", role: "sent" }];
const addresses = (list) => (list ?? []).map((entry) => String(entry.email).toLowerCase());
const domainOf = (address) => address.slice(address.lastIndexOf("@") + 1);
const relayAllowed = () => state.relay.trim() !== "false";

function deliver(from, email, recipients) {
  const status = {};
  for (const rcpt of recipients) {
    const local = state.domains.some((domain) => domain.name === domainOf(rcpt));
    if (local) {
      const target = accountByAddress(rcpt);
      if (!target) { status[rcpt] = { smtpReply: "550 5.1.2 Mailbox does not exist.", delivered: "no", displayed: "unknown" }; continue; }
      target.emails.push({ ...email, id: id("m"), mailboxIds: { inbox: true }, keywords: {}, receivedAt: new Date().toISOString() });
      status[rcpt] = { smtpReply: "250 2.1.5 Queued", delivered: "yes", displayed: "unknown" };
    } else if (relayAllowed()) {
      status[rcpt] = { smtpReply: "250 2.1.5 Queued", delivered: "queued", displayed: "unknown" };
    } else {
      status[rcpt] = { smtpReply: "550 5.7.1 Relay not allowed.", delivered: "no", displayed: "unknown" };
    }
  }
  return status;
}

/** Follows a back-reference to an earlier method's result: only the paths the workspace uses. */
function resolveReference(reference, responses) {
  const earlier = responses.find(([, , callId]) => callId === reference.resultOf);
  if (!earlier) throw new Error(`No result for ${reference.resultOf}`);
  if (reference.path === "/ids") return earlier[1].ids;
  if (reference.path === "/list/*/id") return earlier[1].list.map((entry) => entry.id);
  throw new Error(`Unsupported path ${reference.path}`);
}

function registryGet(list, args, shape) {
  const wanted = args.ids ? list.filter((entry) => args.ids.includes(entry.id)) : list;
  return { list: wanted.map(shape), notFound: (args.ids ?? []).filter((wantedId) => !list.some((entry) => entry.id === wantedId)), state: String(state.next) };
}

function run(name, args, who, responses, created) {
  if (name === "Core/echo") return args;
  if (name.startsWith("x:")) {
    if (!who.admin) return ["error", { type: "forbidden", description: "Administration is for administrators." }];
    switch (name) {
      case "x:Domain/get": return registryGet(state.domains, args, (domain) => ({ id: domain.id, "@type": "Domain", name: domain.name, enable: domain.enable }));
      case "x:Account/get": return registryGet(state.accounts, args, (account) => ({ id: account.id, "@type": "User", name: account.name, domainId: account.domainId, emailAddress: account.emailAddress }));
      case "x:NetworkListener/get": return registryGet(state.listeners, args, (listener) => listener);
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
            if (value["@type"] !== "User" || !value.name || !domain) { out.notCreated[key] = { type: "invalidProperties" }; continue; }
            if (accountByAddress(`${value.name}@${domain.name}`)) { out.notCreated[key] = { type: "alreadyExists" }; continue; }
            const account = addAccount(String(value.name), value.domainId, secret);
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
          } else out.notUpdated[key] = { type: "notFound" };
        }
        for (const gone of args.destroy ?? []) {
          if (name === "x:NetworkListener/set" && state.listeners.some((listener) => listener.id === gone)) {
            state.listeners = state.listeners.filter((listener) => listener.id !== gone);
            out.destroyed.push(gone);
          } else out.notDestroyed[gone] = { type: "notFound" };
        }
        save();
        return out;
      }
      default: return ["error", { type: "unknownMethod" }];
    }
  }
  if (!who.account || (args.accountId && args.accountId !== who.account.id)) return ["error", { type: "accountNotFound" }];
  const account = who.account;
  switch (name) {
    case "Mailbox/get": return { accountId: account.id, list: MAILBOXES.map((box) => ({ ...box, totalEmails: account.emails.filter((email) => email.mailboxIds[box.id]).length })), notFound: [], state: "1" };
    case "Identity/get": return { accountId: account.id, list: [{ id: `identity-${account.id}`, email: account.emailAddress, name: account.name }], notFound: [], state: "1" };
    case "Email/query": {
      const inMailbox = args.filter?.inMailbox;
      const header = args.filter?.header;
      const found = account.emails.filter((email) => (!inMailbox || email.mailboxIds[inMailbox])
        && (!header || (header[0].toLowerCase() === "message-id" && (email.messageId ?? []).includes(String(header[1]).replace(/^<|>$/g, "")))))
        .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
      return { accountId: account.id, ids: found.slice(0, args.limit ?? 50).map((email) => email.id), total: found.length, position: 0, queryState: "1" };
    }
    case "Email/get": {
      const ids = args["#ids"] ? resolveReference(args["#ids"], responses) : args.ids ?? account.emails.map((email) => email.id);
      const list = ids.map((wanted) => account.emails.find((email) => email.id === wanted)).filter(Boolean).map((email) => ({
        id: email.id, threadId: email.id, mailboxIds: email.mailboxIds, keywords: email.keywords, messageId: email.messageId, from: email.from, to: email.to, cc: email.cc ?? [],
        subject: email.subject, receivedAt: email.receivedAt, preview: email.preview,
      }));
      return { accountId: account.id, list, notFound: [], state: "1" };
    }
    case "Email/set": {
      const out = { accountId: account.id, created: {}, notCreated: {}, updated: {} };
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const text = Object.values(value.bodyValues ?? {}).map((part) => part.value).join("\n");
        const email = {
          id: id("m"), mailboxIds: value.mailboxIds ?? {}, keywords: value.keywords ?? {}, messageId: value.messageId ?? [`${randomUUID()}@stand-in`],
          from: value.from ?? [], to: value.to ?? [], cc: value.cc ?? [], subject: value.subject ?? "", preview: text.slice(0, 256), receivedAt: new Date().toISOString(),
        };
        account.emails.push(email);
        out.created[key] = { id: email.id, threadId: email.id, blobId: `blob-${email.id}` };
        created[`#${key}`] = email.id;
      }
      save();
      return out;
    }
    case "EmailSubmission/set": {
      const out = { accountId: account.id, created: {}, notCreated: {} };
      const extra = [];
      for (const [key, value] of Object.entries(args.create ?? {})) {
        const emailId = created[value.emailId] ?? value.emailId;
        const email = account.emails.find((entry) => entry.id === emailId);
        if (!email) { out.notCreated[key] = { type: "invalidProperties", description: "No such email." }; continue; }
        const recipients = value.envelope?.rcptTo?.map((rcpt) => String(rcpt.email).toLowerCase()) ?? [...addresses(email.to), ...addresses(email.cc)];
        const deliveryStatus = deliver(account, email, recipients);
        const accepted = Object.values(deliveryStatus).some((status) => status.smtpReply.startsWith("2"));
        const submission = id("s");
        out.created[key] = { id: submission, undoStatus: accepted ? "pending" : "final", deliveryStatus, sendAt: new Date().toISOString() };
        const onSuccess = args.onSuccessUpdateEmail?.[`#${key}`];
        if (onSuccess) {
          for (const [path, flag] of Object.entries(onSuccess)) {
            const [field, which] = path.split("/");
            if (field === "mailboxIds") { if (flag) email.mailboxIds[which] = true; else delete email.mailboxIds[which]; }
            if (field === "keywords") { if (flag) email.keywords[which] = true; else delete email.keywords[which]; }
          }
          extra.push(["Email/set", { accountId: account.id, updated: { [email.id]: null } }]);
        }
      }
      save();
      return [out, ...extra];
    }
    default: return ["error", { type: "unknownMethod" }];
  }
}

const server = createServer((request, response) => {
  const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const who = caller(request);
  if (!who) { response.writeHead(401, { "www-authenticate": "Basic realm=\"Stalwart\"" }); response.end(); return; }
  if (request.method === "GET" && request.url === "/.well-known/jmap") {
    if (!who.account) { send(404, { type: "about:blank", status: 404, detail: "The administrator has no mail account." }); return; }
    send(200, session(who));
    return;
  }
  if (request.method === "POST" && request.url === "/jmap/") {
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
      send(200, { methodResponses: responses, sessionState: String(state.next) });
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
