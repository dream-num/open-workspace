// A stand-in for Stalwart's Community edition (decision 0027), for the tests of a machine that cannot fetch or run the
// pinned release: JMAP for mail (RFC 8620, RFC 8621) with submission, blobs and sharing, Stalwart's management objects
// (`x:Domain`, `x:Account`, `x:NetworkListener`) on the same endpoint, delivery between its own accounts, and a state
// kept in a file beside its configuration, so that a restart keeps accounts and mail as Stalwart does. It answers only
// what the mail module asks; everything it does not know it refuses as `unknownMethod`.
//
// As a program it is started the way the workspace starts Stalwart: `node stalwart-standin.mjs --config <file>`, with
// STALWART_RECOVERY_ADMIN, STALWART_RECOVERY_MODE and STALWART_RECOVERY_MODE_PORT. In recovery mode it listens on that
// port; otherwise on the HTTP listener its management made, or on STANDIN_PORT. It prints `{"port": n}` once it listens.
// From a test, `startStalwartStandin()` starts one in the process.
//
// /stub/* is the tests' own: /stub/outcome sets what delivery to an address or a domain does (yes, no, queued with a
// reply), /stub/hold makes the next submissions answer late (after they were made), /stub/deliver puts a message in an account
// as if it came from outside, /stub/accounts and /stub/emails show what an account holds.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import MailComposer from "nodemailer/lib/mail-composer";
import PostalMime from "postal-mime";

const ROLES = [["Inbox", "inbox"], ["Drafts", "drafts"], ["Sent", "sent"], ["Trash", "trash"], ["Junk", "junk"], ["Archive", "archive"]];

function emptyState() {
  return { counter: 1, domains: [], accounts: [], listeners: [], mail: {}, blobs: {} };
}

export function createStandin({ dataDir, admin = ["admin", "admin-secret"], version = "1.1.1-standin" } = {}) {
  const file = dataDir ? join(dataDir, "standin-state.json") : undefined;
  let state = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : emptyState();
  const outcomes = new Map();
  let hold = { count: 0, ms: 0 };
  const save = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.part`, JSON.stringify(state));
    renameSync(`${file}.part`, file);
  };
  const next = (prefix) => `${prefix}${(state.counter++).toString(36)}`;
  const accountByLogin = (login) => state.accounts.find((account) => account.emailAddress.toLowerCase() === login.toLowerCase() || account.name === login);
  const accountByAddress = (address) => state.accounts.find((account) => account.emailAddress.toLowerCase() === address.toLowerCase());
  const domainNames = () => state.domains.map((domain) => domain.name.toLowerCase());

  function boxOf(accountId) {
    if (!state.mail[accountId]) {
      state.mail[accountId] = { mailboxes: ROLES.map(([name, role]) => ({ id: next("m"), name, role, parentId: null, shareWith: {} })), emails: [], submissions: [] };
    }
    return state.mail[accountId];
  }
  const putBlob = (bytes, type) => {
    const id = next("b");
    state.blobs[id] = { type, data: Buffer.from(bytes).toString("base64") };
    return id;
  };
  const blobBytes = (id) => (state.blobs[id] ? Buffer.from(state.blobs[id].data, "base64") : undefined);

  function authenticate(header) {
    if (!header?.startsWith("Basic ")) return undefined;
    const [login, ...rest] = Buffer.from(header.slice(6), "base64").toString().split(":");
    const secret = rest.join(":");
    if (login === admin[0] && secret === admin[1]) return { admin: true, id: "admin", emailAddress: "admin", name: "admin" };
    const account = accountByLogin(login);
    return account && account.secret === secret ? account : undefined;
  }

  /** Stores a message's bytes in an account, as delivery or Email/import does. */
  async function store(accountId, raw, { mailboxIds, keywords = {}, receivedAt } = {}) {
    const box = boxOf(accountId);
    const parsed = await PostalMime.parse(raw);
    const blobId = putBlob(raw, "message/rfc822");
    const plain = (list) => (list ?? []).map((entry) => (entry.name ? { name: entry.name, email: entry.address } : { email: entry.address }));
    const strip = (id) => id?.trim().replace(/^<|>$/g, "");
    const ids = (text) => (text ?? "").split(/\s+/).map(strip).filter(Boolean);
    const messageId = strip(parsed.messageId);
    const references = ids(parsed.references);
    const inReplyTo = ids(parsed.inReplyTo);
    const related = [...references, ...inReplyTo];
    const mate = box.emails.find((email) => related.includes(email.messageId) || (email.references ?? []).some((id) => id === messageId || related.includes(id)));
    const text = parsed.text ?? "";
    const attachments = parsed.attachments.map((attachment, index) => {
      const bytes = typeof attachment.content === "string" ? Buffer.from(attachment.content) : Buffer.from(attachment.content);
      return {
        partId: `a${index}`, blobId: putBlob(bytes, attachment.mimeType), type: attachment.mimeType, size: bytes.byteLength,
        name: attachment.filename ?? null, cid: attachment.contentId ?? null, disposition: attachment.disposition ?? "attachment",
      };
    });
    const inbox = box.mailboxes.find((mailbox) => mailbox.role === "inbox").id;
    const email = {
      id: next("e"), blobId, threadId: mate ? mate.threadId : next("t"), mailboxIds: mailboxIds ?? { [inbox]: true }, keywords,
      size: raw.byteLength, receivedAt: receivedAt ?? new Date().toISOString(), messageId, inReplyTo, references,
      from: plain(parsed.from ? [parsed.from] : []), to: plain(parsed.to), cc: plain(parsed.cc), bcc: plain(parsed.bcc), replyTo: plain(parsed.replyTo),
      subject: parsed.subject ?? "", preview: text.replace(/\s+/g, " ").trim().slice(0, 256), text, html: parsed.html ?? null,
      hasAttachment: attachments.some((attachment) => attachment.disposition !== "inline"), attachments,
      headers: parsed.headers.map((header) => [header.key.toLowerCase(), header.value]),
    };
    box.emails.push(email);
    return email;
  }

  function view(email, properties, args) {
    const full = {
      id: email.id, blobId: email.blobId, threadId: email.threadId, mailboxIds: email.mailboxIds, keywords: email.keywords, size: email.size, receivedAt: email.receivedAt,
      messageId: email.messageId ? [email.messageId] : null, inReplyTo: email.inReplyTo.length ? email.inReplyTo : null, references: email.references.length ? email.references : null,
      from: email.from, to: email.to, cc: email.cc, bcc: email.bcc, replyTo: email.replyTo, subject: email.subject, preview: email.preview, hasAttachment: email.hasAttachment,
      textBody: [{ partId: "t", type: "text/plain" }], htmlBody: email.html !== null ? [{ partId: "h", type: "text/html" }] : [{ partId: "t", type: "text/plain" }],
      attachments: email.attachments.map(({ partId, blobId, type, size, name, cid, disposition }) => ({ partId, blobId, type, size, name, cid, disposition })),
      bodyValues: {
        ...(args.fetchTextBodyValues || args.fetchAllBodyValues ? { t: { value: email.text } } : {}),
        ...((args.fetchHTMLBodyValues || args.fetchAllBodyValues) && email.html !== null ? { h: { value: email.html } } : {}),
      },
    };
    const wanted = properties ?? ["id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt", "from", "to", "subject", "preview"];
    return Object.fromEntries(["id", ...wanted].map((name) => [name, full[name]]));
  }

  const lower = (text) => String(text ?? "").toLowerCase();
  const addressText = (list) => list.map((entry) => `${entry.name ?? ""} ${entry.email}`).join(" ");
  function matches(email, filter) {
    if (!filter) return true;
    if (filter.operator) {
      const results = filter.conditions.map((condition) => matches(email, condition));
      return filter.operator === "AND" ? results.every(Boolean) : filter.operator === "OR" ? results.some(Boolean) : !results.some(Boolean);
    }
    for (const [name, value] of Object.entries(filter)) {
      const has = (text) => lower(text).includes(lower(value));
      const ok = {
        inMailbox: () => Boolean(email.mailboxIds[value]),
        inMailboxOtherThan: () => Object.keys(email.mailboxIds).some((id) => !value.includes(id)),
        after: () => Date.parse(email.receivedAt) >= Date.parse(value),
        before: () => Date.parse(email.receivedAt) < Date.parse(value),
        hasAttachment: () => email.hasAttachment === value,
        hasKeyword: () => Boolean(email.keywords[value]),
        notKeyword: () => !email.keywords[value],
        from: () => has(addressText(email.from)),
        to: () => has(addressText(email.to)),
        cc: () => has(addressText(email.cc)),
        bcc: () => has(addressText(email.bcc)),
        subject: () => has(email.subject),
        body: () => has(email.text) || has((email.html ?? "").replace(/<[^>]*>/g, " ")),
        text: () => has(email.subject) || has(addressText([...email.from, ...email.to, ...email.cc])) || has(email.text) || has((email.html ?? "").replace(/<[^>]*>/g, " ")),
        header: () => email.headers.some(([key, text]) => key === lower(value[0]) && (value[1] === undefined || lower(text).includes(lower(value[1])))),
      }[name];
      if (!ok) throw Object.assign(new Error(`unsupportedFilter ${name}`), { jmap: "unsupportedFilter" });
      if (!ok()) return false;
    }
    return true;
  }

  function patch(target, changes) {
    for (const [path, value] of Object.entries(changes)) {
      const parts = path.split("/");
      if (parts.length === 1) target[path] = value;
      else {
        const [field, key] = [parts[0], parts.slice(1).join("/")];
        target[field] = { ...target[field] };
        if (value === null) delete target[field][key];
        else target[field][key] = value;
      }
    }
  }

  /** Delivers a submission: into the recipient's account when it is one of this server's, else as the test says. */
  async function deliver(fromAccount, email, rcptTo) {
    const raw = blobBytes(email.blobId);
    const status = {};
    for (const { email: recipient } of rcptTo) {
      const domain = recipient.slice(recipient.lastIndexOf("@") + 1).toLowerCase();
      const set = outcomes.get(recipient.toLowerCase());
      if (set) {
        status[recipient] = set;
        if (set.delivered === "yes" && accountByAddress(recipient)) await store(accountByAddress(recipient).id, raw, {});
      } else if (domainNames().includes(domain)) {
        const target = accountByAddress(recipient);
        if (target) {
          await store(target.id, raw, {});
          status[recipient] = { smtpReply: "250 2.1.5 Message accepted for delivery", delivered: "yes", displayed: "unknown" };
        } else {
          status[recipient] = { smtpReply: "550 5.1.1 Mailbox does not exist", delivered: "no", displayed: "unknown" };
        }
      } else {
        status[recipient] = outcomes.get(domain) ?? { smtpReply: "250 2.0.0 Accepted by the receiving server", delivered: "yes", displayed: "unknown" };
      }
    }
    return status;
  }

  const unknown = (name) => ["error", { type: "unknownMethod", description: `${name} is not known to the stand-in.` }];

  async function method(caller, name, args, createdIds) {
    const own = () => {
      if (caller.admin) throw Object.assign(new Error("The administrator has no mailbox."), { jmap: "accountNotFound" });
      if (args.accountId && args.accountId !== caller.id) throw Object.assign(new Error("Not this account."), { jmap: "accountNotFound" });
      return boxOf(caller.id);
    };
    const managing = () => {
      if (!caller.admin) throw Object.assign(new Error("Only the administrator manages."), { jmap: "forbidden" });
    };
    const created = {};
    switch (name) {
      case "Mailbox/get": {
        const box = own();
        const list = box.mailboxes.filter((mailbox) => !args.ids || args.ids.includes(mailbox.id)).map((mailbox) => {
          const inside = box.emails.filter((email) => email.mailboxIds[mailbox.id]);
          return { ...mailbox, totalEmails: inside.length, unreadEmails: inside.filter((email) => !email.keywords.$seen).length, myRights: {} };
        });
        return ["Mailbox/get", { accountId: caller.id, state: "s", list, notFound: [] }];
      }
      case "Mailbox/set": {
        const box = own();
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const mailbox = { id: next("m"), name: value.name, role: value.role ?? null, parentId: value.parentId ?? null, shareWith: {} };
          box.mailboxes.push(mailbox);
          created[key] = { id: mailbox.id };
        }
        const updated = {};
        for (const [id, value] of Object.entries(args.update ?? {})) {
          const mailbox = box.mailboxes.find((entry) => entry.id === id);
          if (mailbox) { patch(mailbox, value); updated[id] = null; }
        }
        return ["Mailbox/set", { accountId: caller.id, created, updated, notCreated: {}, notUpdated: {} }];
      }
      case "Email/query": {
        const box = own();
        let list = box.emails.filter((email) => matches(email, args.filter)).sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || b.id.localeCompare(a.id));
        if (args.collapseThreads) {
          const seen = new Set();
          list = list.filter((email) => !seen.has(email.threadId) && seen.add(email.threadId));
        }
        const position = args.position ?? 0;
        const ids = list.slice(position, args.limit ? position + args.limit : undefined).map((email) => email.id);
        return ["Email/query", { accountId: caller.id, queryState: "q", canCalculateChanges: false, position, ids, ...(args.calculateTotal ? { total: list.length } : {}) }];
      }
      case "Email/get": {
        const box = own();
        const ids = args.ids ?? box.emails.map((email) => email.id);
        const list = ids.map((id) => box.emails.find((email) => email.id === id)).filter(Boolean).map((email) => view(email, args.properties, args));
        return ["Email/get", { accountId: caller.id, state: "s", list, notFound: ids.filter((id) => !box.emails.some((email) => email.id === id)) }];
      }
      case "Thread/get": {
        const box = own();
        const list = (args.ids ?? []).map((id) => ({ id, emailIds: box.emails.filter((email) => email.threadId === id).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt)).map((email) => email.id) }))
          .filter((thread) => thread.emailIds.length);
        return ["Thread/get", { accountId: caller.id, state: "s", list, notFound: [] }];
      }
      case "Email/set": {
        const box = own();
        const notCreated = {};
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const files = (value.attachments ?? []).map((part) => ({ filename: part.name ?? undefined, contentType: part.type, content: blobBytes(part.blobId) ?? Buffer.alloc(0) }));
          const text = value.textBody?.[0] ? value.bodyValues?.[value.textBody[0].partId]?.value : undefined;
          const html = value.htmlBody?.[0] ? value.bodyValues?.[value.htmlBody[0].partId]?.value : undefined;
          const person = (entry) => (entry.name ? { name: entry.name, address: entry.email } : entry.email);
          const node = new MailComposer({
            from: (value.from ?? []).map(person), to: (value.to ?? []).map(person), cc: (value.cc ?? []).map(person), bcc: (value.bcc ?? []).map(person),
            subject: value.subject ?? "", text: text ?? "", ...(html ? { html } : {}), ...(value.messageId?.[0] ? { messageId: `<${value.messageId[0]}>` } : {}),
            ...(value.inReplyTo?.[0] ? { inReplyTo: `<${value.inReplyTo[0]}>` } : {}), ...(value.references?.length ? { references: value.references.map((id) => `<${id}>`) } : {}),
            attachments: files,
          }).compile();
          node.keepBcc = true;
          const email = await store(caller.id, await node.build(), { mailboxIds: value.mailboxIds, keywords: value.keywords ?? {} });
          created[key] = { id: email.id, blobId: email.blobId, threadId: email.threadId, size: email.size };
        }
        const updated = {};
        const notUpdated = {};
        for (const [id, value] of Object.entries(args.update ?? {})) {
          const email = box.emails.find((entry) => entry.id === id);
          if (!email) { notUpdated[id] = { type: "notFound" }; continue; }
          patch(email, value);
          updated[id] = null;
        }
        const destroyed = [];
        for (const id of args.destroy ?? []) {
          const at = box.emails.findIndex((entry) => entry.id === id);
          if (at >= 0) { box.emails.splice(at, 1); destroyed.push(id); }
        }
        return ["Email/set", { accountId: caller.id, created, updated, destroyed, notCreated, notUpdated, notDestroyed: {} }];
      }
      case "Email/import": {
        own();
        const notCreated = {};
        for (const [key, value] of Object.entries(args.emails ?? {})) {
          const raw = blobBytes(value.blobId);
          if (!raw) { notCreated[key] = { type: "blobNotFound" }; continue; }
          const email = await store(caller.id, raw, { mailboxIds: value.mailboxIds, keywords: value.keywords ?? {}, receivedAt: value.receivedAt });
          created[key] = { id: email.id, blobId: email.blobId, threadId: email.threadId, size: email.size };
        }
        return ["Email/import", { accountId: caller.id, created, notCreated }];
      }
      case "Identity/get": {
        own();
        return ["Identity/get", { accountId: caller.id, state: "s", list: [{ id: `i-${caller.id}`, name: caller.description ?? caller.name, email: caller.emailAddress, mayDelete: false }], notFound: [] }];
      }
      case "EmailSubmission/set": {
        const box = own();
        const notCreated = {};
        const updated = {};
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const emailId = value.emailId.startsWith("#") ? createdIds[value.emailId.slice(1)] : value.emailId;
          const email = box.emails.find((entry) => entry.id === emailId);
          if (!email) { notCreated[key] = { type: "invalidProperties", description: "No such email." }; continue; }
          if (value.identityId !== `i-${caller.id}`) { notCreated[key] = { type: "forbiddenFrom", description: "This account may not send as that identity." }; continue; }
          if (lower(email.from[0]?.email) !== lower(caller.emailAddress)) { notCreated[key] = { type: "forbiddenFrom", description: `This account may not send as ${email.from[0]?.email}.` }; continue; }
          const rcptTo = value.envelope?.rcptTo ?? [...email.to, ...email.cc, ...email.bcc].map((entry) => ({ email: entry.email }));
          const submission = { id: next("s"), identityId: value.identityId, emailId: email.id, envelope: { mailFrom: { email: caller.emailAddress }, rcptTo }, undoStatus: "final", sendAt: new Date().toISOString() };
          submission.deliveryStatus = await deliver(caller, email, rcptTo);
          box.submissions.push(submission);
          created[key] = { id: submission.id, undoStatus: "final" };
          const after = args.onSuccessUpdateEmail?.[`#${key}`];
          if (after) { patch(email, after); updated[email.id] = null; }
        }
        return ["EmailSubmission/set", { accountId: caller.id, created, notCreated, updated }];
      }
      case "EmailSubmission/get": {
        const box = own();
        const list = box.submissions.filter((entry) => !args.ids || args.ids.includes(entry.id));
        return ["EmailSubmission/get", { accountId: caller.id, state: "s", list, notFound: [] }];
      }
      case "EmailSubmission/query": {
        const box = own();
        const ids = box.submissions.filter((entry) => !args.filter?.emailIds || args.filter.emailIds.includes(entry.emailId)).map((entry) => entry.id);
        return ["EmailSubmission/query", { accountId: caller.id, ids, position: 0 }];
      }
      case "Principal/query": {
        return ["Principal/query", { accountId: caller.id, ids: state.accounts.map((account) => account.id), position: 0 }];
      }
      case "Principal/get": {
        const list = state.accounts.filter((account) => !args.ids || args.ids.includes(account.id)).map((account) => ({ id: account.id, name: account.name, email: account.emailAddress, type: "individual" }));
        return ["Principal/get", { accountId: caller.id, state: "s", list, notFound: [] }];
      }
      case "x:Domain/get": {
        managing();
        return ["x:Domain/get", { accountId: "admin", state: "s", list: state.domains, notFound: [] }];
      }
      case "x:Domain/set": {
        managing();
        const notCreated = {};
        for (const [key, value] of Object.entries(args.create ?? {})) {
          if (state.domains.some((domain) => domain.name === value.name)) { notCreated[key] = { type: "alreadyExists" }; continue; }
          const domain = { id: next("d"), name: value.name, enable: value.enable ?? true, allowRelaying: value.allowRelaying ?? false };
          state.domains.push(domain);
          created[key] = { id: domain.id };
        }
        state.domains = state.domains.filter((domain) => !(args.destroy ?? []).includes(domain.id));
        return ["x:Domain/set", { accountId: "admin", created, notCreated, updated: {}, destroyed: args.destroy ?? [] }];
      }
      case "x:Account/get": {
        managing();
        const list = state.accounts.map(({ secret: _secret, ...account }) => account);
        return ["x:Account/get", { accountId: "admin", state: "s", list, notFound: [] }];
      }
      case "x:Account/set": {
        managing();
        const notCreated = {};
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const domain = state.domains.find((entry) => entry.id === value.domainId);
          if (!domain) { notCreated[key] = { type: "invalidProperties", description: "The domain does not exist." }; continue; }
          const emailAddress = value.emailAddress ?? `${value.name}@${domain.name}`;
          if (accountByAddress(emailAddress)) { notCreated[key] = { type: "alreadyExists" }; continue; }
          const account = { id: next("a"), "@type": value["@type"] ?? "User", name: value.name, domainId: domain.id, emailAddress, description: value.description ?? null, secret: value.credentials?.[0]?.secret ?? null };
          state.accounts.push(account);
          boxOf(account.id);
          created[key] = { id: account.id };
        }
        const updated = {};
        for (const [id, value] of Object.entries(args.update ?? {})) {
          const account = state.accounts.find((entry) => entry.id === id);
          if (!account) continue;
          if (value.credentials?.[0]?.secret) account.secret = value.credentials[0].secret;
          if (value.description !== undefined) account.description = value.description;
          updated[id] = null;
        }
        const destroyed = [];
        for (const id of args.destroy ?? []) {
          state.accounts = state.accounts.filter((entry) => entry.id !== id);
          delete state.mail[id];
          destroyed.push(id);
        }
        return ["x:Account/set", { accountId: "admin", created, notCreated, updated, destroyed }];
      }
      case "x:NetworkListener/get": {
        managing();
        return ["x:NetworkListener/get", { accountId: "admin", state: "s", list: state.listeners, notFound: [] }];
      }
      case "x:NetworkListener/set": {
        managing();
        for (const [key, value] of Object.entries(args.create ?? {})) {
          const listener = { id: next("l"), name: value.name, protocol: value.protocol, bind: value.bind };
          state.listeners.push(listener);
          created[key] = { id: listener.id };
        }
        return ["x:NetworkListener/set", { accountId: "admin", created, notCreated: {}, updated: {}, destroyed: [] }];
      }
      default:
        return unknown(name);
    }
  }

  /** Resolves `#name` back-references (RFC 8620, section 3.7), with `*` flattening arrays. */
  function resolve(args, responses) {
    const out = {};
    for (const [key, value] of Object.entries(args)) {
      if (!key.startsWith("#")) { out[key] = value; continue; }
      const source = responses.find(([name, , id]) => id === value.resultOf && name === value.name);
      if (!source) throw Object.assign(new Error("Back-reference not found."), { jmap: "invalidResultReference" });
      let found = [source[1]];
      for (const step of value.path.split("/").slice(1)) {
        found = step === "*" ? found.flatMap((item) => (Array.isArray(item) ? item : [])) : found.map((item) => item?.[step]);
      }
      const result = value.path.includes("*") ? found.flat() : found[0];
      out[key.slice(1)] = result;
    }
    return out;
  }

  async function handle(request, response, recovery) {
    const url = new URL(request.url, "http://standin");
    const body = await new Promise((done) => { const chunks = []; request.on("data", (chunk) => chunks.push(chunk)); request.on("end", () => done(Buffer.concat(chunks))); });
    const json = (status, value, headers = {}) => { response.writeHead(status, { "Content-Type": "application/json", ...headers }); response.end(JSON.stringify(value)); };
    if (url.pathname.startsWith("/stub/")) return stub(url, body, json);
    if (url.pathname === "/healthz/live" || url.pathname === "/healthz/ready") return json(200, { ok: true });
    const caller = authenticate(request.headers.authorization);
    if (!caller) return json(401, { type: "about:blank", status: 401, detail: "You have to authenticate." }, { "WWW-Authenticate": 'Basic realm="Stalwart"' });
    if (recovery && !caller.admin) return json(403, { detail: "Recovery mode: the administrator only." });
    const base = `http://${request.headers.host}`;
    if (url.pathname === "/.well-known/jmap" || url.pathname === "/jmap/session") {
      const id = caller.id;
      return json(200, {
        capabilities: { "urn:ietf:params:jmap:core": { maxSizeUpload: 50_000_000 }, "urn:ietf:params:jmap:mail": {}, "urn:ietf:params:jmap:submission": {}, "urn:ietf:params:jmap:principals": {}, "urn:stalwart:jmap": { version } },
        accounts: { [id]: { name: caller.emailAddress, isPersonal: true, isReadOnly: false, accountCapabilities: {} } },
        primaryAccounts: { "urn:ietf:params:jmap:mail": id, "urn:ietf:params:jmap:submission": id, "urn:stalwart:jmap": id },
        username: caller.emailAddress, apiUrl: `${base}/jmap/`, downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
        uploadUrl: `${base}/jmap/upload/{accountId}/`, eventSourceUrl: `${base}/jmap/eventsource`, state: "s",
      });
    }
    if (url.pathname.startsWith("/jmap/upload/")) {
      if (caller.admin) return json(403, { detail: "No account." });
      const blobId = putBlob(body, request.headers["content-type"] ?? "application/octet-stream");
      save();
      return json(200, { accountId: caller.id, blobId, type: request.headers["content-type"], size: body.byteLength });
    }
    if (url.pathname.startsWith("/jmap/download/")) {
      const [, , , accountId, blobId] = url.pathname.split("/").map(decodeURIComponent);
      const owned = state.mail[caller.id];
      const known = accountId === caller.id && owned && (owned.emails.some((email) => email.blobId === blobId || email.attachments.some((part) => part.blobId === blobId)) || state.blobs[blobId]);
      const bytes = known ? blobBytes(blobId) : undefined;
      if (!bytes) return json(404, { detail: "Blob not found." });
      response.writeHead(200, { "Content-Type": url.searchParams.get("accept") || state.blobs[blobId].type });
      return response.end(bytes);
    }
    if (url.pathname === "/jmap/" || url.pathname === "/jmap") {
      let call;
      try { call = JSON.parse(body.toString()); } catch { return json(400, { type: "urn:ietf:params:jmap:error:notJSON" }); }
      const responses = [];
      const createdIds = {};
      for (const [name, args, id] of call.methodCalls) {
        try {
          const [answerName, answer] = await method(caller, name, resolve(args, responses), createdIds);
          for (const [key, made] of Object.entries(answer.created ?? {})) createdIds[key] = made.id;
          responses.push([answerName, answer, id]);
        } catch (error) {
          responses.push(["error", { type: error.jmap ?? "serverFail", description: error.message }, id]);
        }
      }
      save();
      const held = (name) => name === "EmailSubmission/set";
      if (hold.count > 0 && call.methodCalls.some(([name]) => held(name))) {
        hold.count--;
        await new Promise((done) => setTimeout(done, hold.ms));
      }
      return json(200, { methodResponses: responses, sessionState: "s" });
    }
    return json(404, { detail: "Not found." });
  }

  async function stub(url, body, json) {
    const input = body.length ? JSON.parse(body.toString()) : {};
    switch (url.pathname) {
      case "/stub/reset":
        state = emptyState();
        outcomes.clear();
        hold = { count: 0, ms: 0 };
        save();
        return json(200, {});
      case "/stub/outcome":
        // For a whole domain, or for one address, which comes first.
        outcomes.set((input.address ?? input.domain).toLowerCase(), { smtpReply: input.smtpReply ?? "", delivered: input.delivered, displayed: "unknown" });
        return json(200, {});
      case "/stub/hold":
        hold = { count: input.count ?? 1, ms: input.ms ?? 0 };
        return json(200, {});
      case "/stub/deliver": {
        const account = accountByAddress(input.to);
        if (!account) return json(404, { detail: "No such account." });
        const email = await store(account.id, Buffer.from(input.raw), {});
        save();
        return json(200, { id: email.id });
      }
      case "/stub/accounts":
        return json(200, state.accounts.map(({ secret: _secret, ...account }) => account));
      case "/stub/emails": {
        const account = accountByAddress(url.searchParams.get("address") ?? "");
        const box = account && state.mail[account.id];
        if (!box) return json(404, { detail: "No such account." });
        return json(200, box.emails.map((email) => ({
          id: email.id, subject: email.subject, messageId: email.messageId, from: email.from, to: email.to, receivedAt: email.receivedAt, keywords: email.keywords,
          folders: Object.keys(email.mailboxIds).map((id) => box.mailboxes.find((mailbox) => mailbox.id === id)?.name ?? id), attachments: email.attachments.length,
          raw: url.searchParams.has("raw") ? blobBytes(email.blobId).toString() : undefined,
        })));
      }
      case "/stub/mailboxes": {
        const account = accountByAddress(url.searchParams.get("address") ?? "");
        const box = account && state.mail[account.id];
        return box ? json(200, box.mailboxes) : json(404, { detail: "No such account." });
      }
      default:
        return json(404, { detail: "No such stub." });
    }
  }

  return { handle, state: () => state };
}

/** Starts a stand-in in this process, on a free port of the machine itself. */
export async function startStalwartStandin(options = {}) {
  const standin = createStandin(options);
  const server = createServer((request, response) => {
    standin.handle(request, response, false).catch((error) => { response.writeHead(500); response.end(String(error?.stack ?? error)); });
  });
  await new Promise((done) => server.listen(options.port ?? 0, "127.0.0.1", done));
  const { port } = server.address();
  return {
    port, url: `http://127.0.0.1:${port}`, admin: options.admin ?? ["admin", "admin-secret"],
    stub: (path, input) => fetch(`http://127.0.0.1:${port}/stub/${path}`, { method: input === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json" }, body: input === undefined ? undefined : JSON.stringify(input) }).then((answer) => answer.json()),
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }),
  };
}

// As a program: started the way the workspace starts Stalwart.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const at = args.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
  const config = at < 0 ? undefined : args[at].includes("=") ? args[at].split("=")[1] : args[at + 1];
  const dataDir = config ? dirname(config) : undefined;
  const admin = (process.env.STALWART_RECOVERY_ADMIN ?? "admin:admin-secret").split(":");
  const recovery = ["1", "true"].includes((process.env.STALWART_RECOVERY_MODE ?? "").toLowerCase());
  const standin = createStandin({ dataDir, admin: [admin[0], admin.slice(1).join(":")] });
  const listener = standin.state().listeners.find((entry) => entry.protocol === "http");
  const [host, port] = recovery || !listener
    ? ["127.0.0.1", Number(process.env.STALWART_RECOVERY_MODE_PORT ?? process.env.STANDIN_PORT ?? 0)]
    : [listener.bind[0].slice(0, listener.bind[0].lastIndexOf(":")), Number(listener.bind[0].slice(listener.bind[0].lastIndexOf(":") + 1))];
  const server = createServer((request, response) => {
    standin.handle(request, response, recovery).catch((error) => { response.writeHead(500); response.end(String(error?.stack ?? error)); });
  });
  server.listen(port, host, () => process.stdout.write(`${JSON.stringify({ port: server.address().port, recovery })}\n`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
