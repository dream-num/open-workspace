// A stand-in for Google's and Microsoft's sign-in and for the parts of the Gmail API and Microsoft Graph the mail
// module uses (MAIL-001, MAIL-007, MAIL-025), for the tests of a machine that reaches neither: OAuth's authorization
// code with PKCE, which consents at once as the person the test names; tokens and their renewal; Gmail's labels,
// threads, messages, drafts and sending; Graph's folders, messages, MIME, sending and the shared mailboxes a person
// is given, with or without the right to send as them. Mail between its own people is delivered to them.
//
// As a program it listens on PORT, or a free port, and prints `{"port": n}`. /stub/* is the tests': /stub/reset, /stub/client {id, secret},
// /stub/user {provider, email, name}, /stub/consent {provider, email} (who signs in next), /stub/revoke {provider,
// email}, /stub/shared {address, members: {email: {sendAs}}}, /stub/messages?provider=&email=.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import PostalMime from "postal-mime";

export function createApisStandin() {
  let state;
  const reset = () => {
    state = { client: { id: "workspace-app", secret: "app-secret" }, users: new Map(), consent: {}, codes: new Map(), tokens: new Map(), refresh: new Map(), shared: new Map(), counter: 1 };
  };
  reset();
  const next = (prefix) => `${prefix}${(state.counter++).toString(36)}`;
  const key = (provider, email) => `${provider}:${email.toLowerCase()}`;
  const user = (provider, email) => state.users.get(key(provider, email));

  function addUser(provider, email, name = email) {
    const made = { provider, email: email.toLowerCase(), name, messages: [], labels: [], revoked: false };
    state.users.set(key(provider, email), made);
    return made;
  }
  async function store(owner, raw, labels, at = Date.now()) {
    const parsed = await PostalMime.parse(raw);
    const strip = (id) => id?.trim().replace(/^<|>$/g, "");
    const related = [strip(parsed.inReplyTo), ...(parsed.references ?? "").split(/\s+/).map(strip)].filter(Boolean);
    const mate = owner.messages.find((message) => related.includes(message.messageId));
    const message = {
      id: next("m"), threadId: mate?.threadId ?? next("t"), raw: Buffer.from(raw), labels: new Set(labels), at, messageId: strip(parsed.messageId) ?? "",
      from: parsed.from ? [parsed.from] : [], to: parsed.to ?? [], subject: parsed.subject ?? "", text: parsed.text ?? "", hasAttachment: parsed.attachments.some((part) => part.disposition !== "inline"),
    };
    owner.messages.push(message);
    return message;
  }
  async function deliver(provider, raw, sender) {
    const parsed = await PostalMime.parse(raw);
    for (const rcpt of [...(parsed.to ?? []), ...(parsed.cc ?? []), ...(parsed.bcc ?? [])]) {
      const target = user(provider, rcpt.address ?? "");
      if (target && target !== sender) await store(target, raw, provider === "gmail" ? ["INBOX", "UNREAD"] : ["inbox"]);
    }
  }

  // ---- OAuth, for both ----
  function authorize(provider, url, response) {
    const email = state.consent[provider];
    if (url.searchParams.get("client_id") !== state.client.id || !email) { response.writeHead(400); return response.end("unknown client or nobody to consent"); }
    const code = next("code");
    state.codes.set(code, { provider, email, challenge: url.searchParams.get("code_challenge"), redirect: url.searchParams.get("redirect_uri") });
    response.writeHead(302, { Location: `${url.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}` });
    response.end();
  }
  function token(provider, form, json) {
    if (form.get("client_id") !== state.client.id || form.get("client_secret") !== state.client.secret) return json(401, { error: "invalid_client" });
    let email;
    if (form.get("grant_type") === "authorization_code") {
      const code = state.codes.get(form.get("code"));
      state.codes.delete(form.get("code"));
      const verified = code && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === code.challenge && code.redirect === form.get("redirect_uri");
      if (!verified || code.provider !== provider) return json(400, { error: "invalid_grant", error_description: "The code or its verifier is wrong." });
      email = code.email;
    } else {
      email = state.refresh.get(form.get("refresh_token"));
      if (!email || user(provider, email)?.revoked) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    }
    const access = randomBytes(12).toString("hex");
    const refresh = randomBytes(12).toString("hex");
    state.tokens.set(access, { provider, email });
    state.refresh.set(refresh, email);
    return json(200, { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" });
  }
  function caller(provider, request) {
    const found = state.tokens.get((request.headers.authorization ?? "").replace(/^Bearer /, ""));
    const person = found && found.provider === provider ? user(provider, found.email) : undefined;
    return person && !person.revoked ? person : undefined;
  }

  // ---- Gmail ----
  const SYSTEM = ["INBOX", "SENT", "DRAFT", "TRASH", "SPAM", "STARRED", "UNREAD", "IMPORTANT"];
  const header = (message, name) => {
    const head = message.raw.toString("utf8").split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    return new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
  };
  function gmailMatches(message, q) {
    const lower = (text) => String(text ?? "").toLowerCase();
    for (const match of q.matchAll(/(\w+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/g)) {
      const [, operator, , quoted, phrase, word] = match;
      const value = lower(quoted ?? match[2] ?? phrase ?? word);
      const people = (list) => lower(list.map((entry) => `${entry.name} ${entry.address}`).join(" "));
      const ok = operator === "from" ? people(message.from).includes(value) : operator === "to" ? people(message.to).includes(value)
        : operator === "subject" ? lower(message.subject).includes(value) : operator === "after" ? message.at >= Number(value) * 1000 : operator === "before" ? message.at < Number(value) * 1000
          : operator === "has" ? message.hasAttachment : operator === "is" ? message.labels.has(value.toUpperCase()) : operator === "rfc822msgid" ? lower(message.messageId) === value
            : `${lower(message.subject)} ${lower(message.text)} ${people(message.from)} ${people(message.to)}`.includes(value);
      if (!ok) return false;
    }
    return true;
  }
  async function gmail(request, url, body, json) {
    const me = caller("gmail", request);
    if (!me) return json(401, { error: { code: 401, message: "Invalid Credentials" } });
    const path = url.pathname.replace(/^\/gmail\/v1\/users\/me/, "");
    const messageView = (message, format) => format === "raw" ? { id: message.id, threadId: message.threadId, labelIds: [...message.labels], raw: message.raw.toString("base64url"), internalDate: String(message.at), sizeEstimate: message.raw.length }
      : format === "minimal" ? { id: message.id, threadId: message.threadId, labelIds: [...message.labels] }
        : { id: message.id, threadId: message.threadId, labelIds: [...message.labels], snippet: message.text.slice(0, 100), internalDate: String(message.at), sizeEstimate: message.raw.length,
          payload: { mimeType: message.hasAttachment ? "multipart/mixed" : "text/plain", headers: ["From", "To", "Subject"].map((name) => ({ name, value: header(message, name) })) } };
    const live = me.messages;
    let match;
    if (path === "/profile") return json(200, { emailAddress: me.email, messagesTotal: live.length });
    if (path === "/labels") return json(200, { labels: [...SYSTEM.map((id) => ({ id, name: id, type: "system" })), ...me.labels.map((name) => ({ id: name, name, type: "user" }))] });
    if ((match = /^\/labels\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(match[1]);
      const inside = live.filter((message) => message.labels.has(id));
      return json(200, { id, name: id, messagesTotal: inside.length, messagesUnread: inside.filter((message) => message.labels.has("UNREAD")).length });
    }
    if (path === "/threads" || path === "/messages") {
      const label = url.searchParams.get("labelIds");
      const found = live.filter((message) => (!label || message.labels.has(label)) && (label === "TRASH" || label === "SPAM" || !message.labels.has("TRASH")) && gmailMatches(message, url.searchParams.get("q") ?? ""))
        .sort((a, b) => b.at - a.at);
      if (path === "/messages") return json(200, { messages: found.map((message) => ({ id: message.id, threadId: message.threadId })), resultSizeEstimate: found.length });
      const threads = [...new Set(found.map((message) => message.threadId))];
      return json(200, { threads: threads.slice(0, Number(url.searchParams.get("maxResults") ?? 100)).map((id) => ({ id })), resultSizeEstimate: threads.length });
    }
    if ((match = /^\/threads\/([^/]+)$/.exec(path))) {
      const messages = live.filter((message) => message.threadId === decodeURIComponent(match[1])).sort((a, b) => a.at - b.at);
      return messages.length ? json(200, { id: match[1], messages: messages.map((message) => messageView(message, url.searchParams.get("format"))) }) : json(404, {});
    }
    if (path === "/messages/batchModify") {
      for (const message of live.filter((entry) => body.ids.includes(entry.id))) {
        for (const label of body.addLabelIds ?? []) message.labels.add(label);
        for (const label of body.removeLabelIds ?? []) message.labels.delete(label);
      }
      return json(204, undefined);
    }
    if (path === "/messages/send") {
      const raw = Buffer.from(body.raw, "base64url");
      const parsed = await PostalMime.parse(raw);
      if ((parsed.from?.address ?? "").toLowerCase() !== me.email) return json(403, { error: { message: "Sending as another address is not allowed." } });
      const sent = await store(me, raw, ["SENT"]);
      await deliver("gmail", raw, me);
      return json(200, { id: sent.id, threadId: sent.threadId, labelIds: ["SENT"] });
    }
    if ((match = /^\/messages\/([^/]+)$/.exec(path))) {
      const message = live.find((entry) => entry.id === decodeURIComponent(match[1]));
      return message ? json(200, messageView(message, url.searchParams.get("format"))) : json(404, {});
    }
    if ((match = /^\/messages\/([^/]+)\/trash$/.exec(path))) {
      const message = live.find((entry) => entry.id === match[1]);
      if (!message) return json(404, {});
      message.labels.delete("INBOX");
      message.labels.add("TRASH");
      return json(200, messageView(message, "minimal"));
    }
    if (path === "/drafts" && request.method === "POST") {
      const draft = await store(me, Buffer.from(body.message.raw, "base64url"), ["DRAFT"]);
      return json(200, { id: `d${draft.id}`, message: { id: draft.id } });
    }
    if ((match = /^\/drafts\/d(.+)$/.exec(path))) {
      const at = live.findIndex((entry) => entry.id === match[1]);
      if (at < 0) return json(404, {});
      live.splice(at, 1);
      if (request.method === "DELETE") return json(204, undefined);
      const draft = await store(me, Buffer.from(body.message.raw, "base64url"), ["DRAFT"]);
      return json(200, { id: `d${draft.id}`, message: { id: draft.id } });
    }
    return json(404, { error: { message: `${request.method} ${path} is not known to the stand-in` } });
  }

  // ---- Microsoft Graph ----
  const WELL_KNOWN = { inbox: "Inbox", sentitems: "Sent Items", drafts: "Drafts", deleteditems: "Deleted Items", junkemail: "Junk Email", archive: "Archive" };
  const folderId = (owner, name) => `${owner.email}|${name}`;
  async function graph(request, url, raw, json) {
    const me = caller("microsoft", request);
    if (!me) return json(401, { error: { code: "InvalidAuthenticationToken" } });
    let path = url.pathname.replace(/^\/graph\/v1\.0/, "");
    let owner = me;
    let member;
    const users = /^\/users\/([^/]+)(.*)$/.exec(path);
    if (users) {
      const address = decodeURIComponent(users[1]).toLowerCase();
      path = users[2];
      if (address !== me.email) {
        const shared = state.shared.get(address);
        member = shared?.members[me.email];
        if (!shared || !member) return json(403, { error: { code: "ErrorAccessDenied", message: "Access is denied." } });
        owner = user("microsoft", address) ?? addUser("microsoft", address, address);
      }
    } else path = path.replace(/^\/me/, "");
    const body = raw.length && /json/.test(request.headers["content-type"] ?? "") ? JSON.parse(raw.toString()) : undefined;
    const view = (message) => ({
      id: message.id, conversationId: message.threadId, subject: message.subject, bodyPreview: message.text.slice(0, 100), receivedDateTime: new Date(message.at).toISOString(),
      isRead: !message.labels.has("unread"), hasAttachments: message.hasAttachment, parentFolderId: folderId(owner, [...message.labels].find((label) => WELL_KNOWN[label] || label.startsWith("f:")) ?? "inbox"),
      from: message.from[0] ? { emailAddress: { name: message.from[0].name, address: message.from[0].address } } : undefined,
      toRecipients: message.to.map((entry) => ({ emailAddress: { name: entry.name, address: entry.address } })), flag: { flagStatus: message.labels.has("flagged") ? "flagged" : "notFlagged" },
      internetMessageId: `<${message.messageId}>`,
    });
    let match;
    if (path === "" && request.method === "GET") return json(200, { mail: owner.email, userPrincipalName: owner.email, displayName: owner.name });
    if ((match = /^\/mailFolders\/([a-z]+)$/.exec(path)) && WELL_KNOWN[match[1]]) return json(200, { id: folderId(owner, match[1]), displayName: WELL_KNOWN[match[1]] });
    if (path === "/mailFolders") {
      return json(200, { value: Object.entries(WELL_KNOWN).map(([name, displayName]) => {
        const inside = owner.messages.filter((message) => message.labels.has(name));
        return { id: folderId(owner, name), displayName, totalItemCount: inside.length, unreadItemCount: inside.filter((message) => message.labels.has("unread")).length };
      }) });
    }
    const inFolder = /^\/mailFolders\/([^/]+)\/messages$/.exec(path);
    if (inFolder || path === "/messages" && request.method === "GET") {
      const folder = inFolder ? decodeURIComponent(inFolder[1]).split("|").pop() : undefined;
      let found = owner.messages.filter((message) => (folder ? message.labels.has(folder) : !message.labels.has("deleteditems")));
      const filter = url.searchParams.get("$filter") ?? "";
      for (const clause of filter.split(/ and /).filter(Boolean)) {
        const [, field, value] = /^(\S+) eq '?(.*?)'?$/.exec(clause) ?? [];
        found = found.filter((message) => field === "conversationId" ? message.threadId === value : field === "internetMessageId" ? `<${message.messageId}>` === value
          : field === "flag/flagStatus" ? message.labels.has("flagged") : field === "isRead" ? message.labels.has("unread") === (value === "false") : true);
      }
      const search = (url.searchParams.get("$search") ?? "").replace(/^"|"$/g, "").replace(/\\"/g, '"');
      for (const term of search.split(" AND ").filter(Boolean)) {
        const parsed = /^(\w+)(:|>=|<)"?([^"]*)"?$/.exec(term);
        const [field, operator, value] = parsed ? [parsed[1], parsed[2], parsed[3]] : ["", "", term.replace(/"/g, "")];
        const lower = value.toLowerCase();
        found = found.filter((message) => field === "from" ? JSON.stringify(message.from).toLowerCase().includes(lower) : field === "to" ? JSON.stringify(message.to).toLowerCase().includes(lower)
          : field === "subject" ? message.subject.toLowerCase().includes(lower) : field === "body" ? message.text.toLowerCase().includes(lower) : field === "hasattachments" ? message.hasAttachment
            : field === "received" ? (operator === ">=" ? message.at >= Date.parse(value) : message.at < Date.parse(value)) : `${message.subject} ${message.text}`.toLowerCase().includes(lower));
      }
      found.sort((a, b) => b.at - a.at);
      const skip = Number(url.searchParams.get("$skip") ?? 0);
      return json(200, { "@odata.count": found.length, value: found.slice(skip, skip + Number(url.searchParams.get("$top") ?? 10)).map(view) });
    }
    if (path === "/sendMail" || (path === "/messages" && request.method === "POST")) {
      const mime = Buffer.from(raw.toString(), "base64");
      const parsed = await PostalMime.parse(mime);
      if (path === "/messages") return json(201, view(await store(owner, mime, ["drafts"])));
      if ((parsed.from?.address ?? "").toLowerCase() !== owner.email) return json(403, { error: { code: "ErrorSendAsDenied", message: "The user account which was used to submit this request does not have the right to send mail on behalf of the specified sending account." } });
      if (member && !member.sendAs) return json(403, { error: { code: "ErrorSendAsDenied", message: "You do not have SendAs permission for this mailbox." } });
      await store(owner, mime, ["sentitems"]);
      await deliver("microsoft", mime, owner);
      return json(202, undefined);
    }
    if ((match = /^\/messages\/([^/]+)(\/\$value|\/move)?$/.exec(path))) {
      const message = owner.messages.find((entry) => entry.id === decodeURIComponent(match[1]));
      if (!message) return json(404, { error: { code: "ErrorItemNotFound" } });
      if (match[2] === "/$value") { response(200, message.raw, "message/rfc822"); return undefined; }
      if (match[2] === "/move") {
        for (const name of Object.keys(WELL_KNOWN)) message.labels.delete(name);
        message.labels.add(body.destinationId.split("|").pop());
        return json(201, view(message));
      }
      if (request.method === "DELETE") { owner.messages.splice(owner.messages.indexOf(message), 1); return json(204, undefined); }
      if (request.method === "PATCH") {
        if (body.isRead !== undefined) { if (body.isRead) message.labels.delete("unread"); else message.labels.add("unread"); }
        if (body.flag) { if (body.flag.flagStatus === "flagged") message.labels.add("flagged"); else message.labels.delete("flagged"); }
        return json(200, view(message));
      }
      return json(200, view(message));
    }
    return json(404, { error: { message: `${request.method} ${path} is not known to the stand-in` } });
  }

  let response;
  async function handle(request, reply) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(request.url, "http://standin");
    response = (status, bytes, type) => { reply.writeHead(status, { "Content-Type": type }); reply.end(bytes); };
    const json = (status, value) => { reply.writeHead(status, value === undefined ? {} : { "Content-Type": "application/json" }); reply.end(value === undefined ? undefined : JSON.stringify(value)); };
    const input = raw.length && /json/.test(request.headers["content-type"] ?? "") ? JSON.parse(raw.toString()) : {};
    if (url.pathname.startsWith("/stub/")) {
      switch (url.pathname) {
        case "/stub/reset": reset(); return json(200, {});
        case "/stub/client": state.client = { id: input.id, secret: input.secret }; return json(200, {});
        case "/stub/user": { const made = user(input.provider, input.email) ?? addUser(input.provider, input.email, input.name); made.revoked = false; return json(200, { email: made.email }); }
        case "/stub/consent": state.consent[input.provider] = input.email.toLowerCase(); return json(200, {});
        case "/stub/revoke": { const found = user(input.provider, input.email); if (found) found.revoked = true; return json(200, {}); }
        case "/stub/shared": state.shared.set(input.address.toLowerCase(), { members: Object.fromEntries(Object.entries(input.members).map(([email, rights]) => [email.toLowerCase(), rights])) }); addUser("microsoft", input.address, input.address); return json(200, {});
        case "/stub/messages": { const found = user(url.searchParams.get("provider"), url.searchParams.get("email") ?? ""); return json(200, (found?.messages ?? []).map((message) => ({ id: message.id, subject: message.subject, labels: [...message.labels] }))); }
        default: return json(404, {});
      }
    }
    if (url.pathname === "/google/authorize") return authorize("gmail", url, reply);
    if (url.pathname === "/google/token") return token("gmail", new URLSearchParams(raw.toString()), json);
    if (/^\/microsoft\/[^/]+\/oauth2\/v2\.0\/authorize$/.test(url.pathname)) return authorize("microsoft", url, reply);
    if (/^\/microsoft\/[^/]+\/oauth2\/v2\.0\/token$/.test(url.pathname)) return token("microsoft", new URLSearchParams(raw.toString()), json);
    if (url.pathname.startsWith("/gmail/v1/users/me")) return gmail(request, url, input, json);
    if (url.pathname.startsWith("/graph/v1.0")) return graph(request, url, raw, json);
    return json(404, {});
  }
  return { handle };
}

export async function startApisStandin(port = 0) {
  const standin = createApisStandin();
  const server = createServer((request, reply) => { standin.handle(request, reply).catch((error) => { reply.writeHead(500); reply.end(String(error?.stack ?? error)); }); });
  await new Promise((done) => server.listen(port, "127.0.0.1", done));
  return { port: server.address().port, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startApisStandin(Number(process.env.PORT ?? 0));
  process.stdout.write(`${JSON.stringify({ port: started.port })}\n`);
  process.on("SIGTERM", () => started.close().then(() => process.exit(0)));
}
