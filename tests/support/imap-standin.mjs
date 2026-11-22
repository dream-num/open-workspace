// A stand-in for a mail server reached by IMAP and SMTP, for the tests of a machine with no mail server: enough of
// IMAP4rev1 (RFC 3501) with UIDPLUS, MOVE and SPECIAL-USE for the mail module's IMAP provider and for bringing old mail
// in (MAIL-100 to MAIL-107), and an SMTP submission server (RFC 5321, AUTH PLAIN and LOGIN) that delivers to its own
// accounts. It runs without TLS, on the machine itself only. It keeps what a test needs to check that a mailbox was
// only read: FETCH BODY[] sets \Seen, BODY.PEEK[] does not, and EXAMINE refuses every change.
//
// As a program it prints `{"imap": n, "smtp": n, "control": n}` once it listens. /stub/* on the control port is the
// tests': /stub/reset, /stub/account {address, password, folders: [{name, specialUse, messages: [{raw, flags, date}]}]},
// /stub/state?address= (folders with each message's UID, flags, date and Message-ID), /stub/password, /stub/fail
// {uid, folder, times} (the next fetches of that message fail), /stub/hold {ms} (each FETCH waits), /stub/fetches (how many
// FETCH commands have come, held or not).
import { createServer as createTcp } from "node:net";
import { createServer as createHttp } from "node:http";
import { fileURLToPath } from "node:url";

const SPECIAL = { inbox: "", sent: "\\Sent", drafts: "\\Drafts", trash: "\\Trash", junk: "\\Junk", archive: "\\Archive", all: "\\All" };
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const imapDate = (at) => {
  const date = new Date(at);
  const pad = (number) => String(number).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
};
const quote = (text) => `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function createMailStandin() {
  let accounts = new Map();
  let failing = new Map();
  let holdMs = 0;
  let fetches = 0;
  const reset = () => { accounts = new Map(); failing = new Map(); holdMs = 0; fetches = 0; };

  function account(address, password, folders = []) {
    const box = { address, password, folders: new Map() };
    for (const name of ["INBOX", "Sent", "Drafts", "Trash"]) box.folders.set(name, folder(name, SPECIAL[name.toLowerCase()] ?? ""));
    for (const given of folders) {
      const kept = box.folders.get(given.name) ?? folder(given.name, given.specialUse ?? "");
      kept.specialUse = given.specialUse ?? kept.specialUse;
      box.folders.set(given.name, kept);
      for (const message of given.messages ?? []) append(kept, Buffer.from(message.raw), message.flags ?? [], message.date ?? Date.now());
    }
    accounts.set(address.toLowerCase(), box);
    return box;
  }
  function folder(name, specialUse) { return { name, specialUse, uidValidity: Math.floor(Date.now() / 1000) % 1_000_000_000 + accounts.size + name.length, nextUid: 1, messages: [] }; }
  function append(target, raw, flags, date) {
    const message = { uid: target.nextUid++, raw, flags: new Set(flags), date };
    target.messages.push(message);
    return message;
  }
  const headerOf = (raw, name) => {
    const head = raw.toString("utf8").split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    return new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
  };

  // ---- IMAP ----
  function imapSession(socket) {
    let box;
    let selected;
    let readOnly = false;
    let buffer = Buffer.alloc(0);
    let pending; // a command waiting for its literal
    let idling;
    let continuation; // an AUTHENTICATE waiting for its next line
    const send = (line) => socket.write(`${line}\r\n`);
    send("* OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE SPECIAL-USE AUTH=PLAIN] Stand-in ready");

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (pending && pending.need > 0) {
          if (buffer.length < pending.need) return;
          pending.parts.push(buffer.subarray(0, pending.need));
          buffer = buffer.subarray(pending.need);
          pending.need = 0;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 2);
        if (idling) { if (line.trim().toUpperCase() === "DONE") { send(`${idling} OK IDLE done`); idling = undefined; } continue; }
        if (continuation) { const done = continuation; continuation = undefined; done(line.trim()); continue; }
        const literal = /\{(\d+)\}$/.exec(line);
        if (pending) pending.parts.push(Buffer.from(line));
        else pending = { parts: [Buffer.from(line)], need: 0 };
        if (literal) {
          pending.need = Number(literal[1]);
          pending.parts[pending.parts.length - 1] = Buffer.from(line.slice(0, literal.index));
          pending.parts.push(Symbol.for("literal"));
          send("+ Ready");
          continue;
        }
        const parts = pending.parts;
        pending = undefined;
        void run(parts).catch((error) => send(`* BAD ${error.message}`));
      }
    });

    /** Turns a command's line and literals into its words: atoms, quoted strings, literals and parenthesized lists. */
    function words(parts) {
      const out = [];
      const stack = [out];
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (part === Symbol.for("literal")) { stack.at(-1).push(parts[++index]); continue; }
        const text = part.toString("utf8");
        for (let at = 0; at < text.length;) {
          const char = text[at];
          if (char === " ") { at++; continue; }
          if (char === "(") { const list = []; stack.at(-1).push(list); stack.push(list); at++; continue; }
          if (char === ")") { stack.pop(); at++; continue; }
          if (char === '"') {
            let value = "";
            at++;
            while (at < text.length && text[at] !== '"') { if (text[at] === "\\") at++; value += text[at++]; }
            at++;
            stack.at(-1).push(value);
            continue;
          }
          let atom = "";
          let depth = 0;
          while (at < text.length && (depth > 0 || (text[at] !== " " && text[at] !== ")" && text[at] !== "("))) {
            if (text[at] === "[") depth++;
            if (text[at] === "]") depth--;
            atom += text[at++];
          }
          // A section such as BODY.PEEK[HEADER.FIELDS (FROM TO)] carries its own parentheses.
          if (atom.includes("[") && !atom.includes("]")) {
            const close = text.indexOf("]", at);
            atom += text.slice(at, close + 1);
            at = close + 1;
          }
          stack.at(-1).push(atom);
        }
      }
      return out;
    }

    const uidsIn = (set, messages, byUid) => {
      const max = byUid ? Math.max(0, ...messages.map((message) => message.uid)) : messages.length;
      const ranges = String(set).split(",").map((range) => range.split(":").map((value) => (value === "*" ? max : Number(value))));
      return messages.filter((message, index) => {
        const key = byUid ? message.uid : index + 1;
        return ranges.some(([low, high = low]) => key >= Math.min(low, high) && key <= Math.max(low, high));
      });
    };

    function matches(message, criteria) {
      const raw = message.raw.toString("utf8");
      const has = (header, text) => headerOf(message.raw, header).toLowerCase().includes(String(text).toLowerCase());
      for (let index = 0; index < criteria.length; index++) {
        const key = String(criteria[index]).toUpperCase();
        const next = () => criteria[++index];
        let ok = true;
        switch (key) {
          case "ALL": break;
          case "UID": ok = uidsIn(next(), [message], true).length > 0; break;
          case "SEEN": ok = message.flags.has("\\Seen"); break;
          case "UNSEEN": ok = !message.flags.has("\\Seen"); break;
          case "FLAGGED": ok = message.flags.has("\\Flagged"); break;
          case "DELETED": ok = message.flags.has("\\Deleted"); break;
          case "UNDELETED": ok = !message.flags.has("\\Deleted"); break;
          case "FROM": ok = has("From", next()); break;
          case "TO": ok = has("To", next()); break;
          case "SUBJECT": ok = has("Subject", next()); break;
          case "HEADER": { const name = next(); const value = next(); ok = has(name, value); break; }
          case "BODY": ok = raw.split(/\r?\n\r?\n/).slice(1).join("\n").toLowerCase().includes(String(next()).toLowerCase()); break;
          case "TEXT": ok = raw.toLowerCase().includes(String(next()).toLowerCase()); break;
          case "SINCE": ok = message.date >= Date.parse(next()); break;
          case "BEFORE": ok = message.date < Date.parse(next()); break;
          case "NOT": ok = !matches(message, [next()].flat()); break;
          default:
            if (Array.isArray(criteria[index])) { ok = matches(message, criteria[index]); break; }
            if (/^[\d*:,]+$/.test(key)) { ok = uidsIn(key, selected.messages, false).includes(message); break; }
            throw new Error(`SEARCH ${key} is not known to the stand-in`);
        }
        if (!ok) return false;
      }
      return true;
    }

    async function fetchOne(message, items, byUid) {
      const index = selected.messages.indexOf(message) + 1;
      const fail = failing.get(`${selected.name}:${message.uid}`);
      if (fail && fail > 0 && items.some((item) => /^BODY/i.test(String(item)))) {
        failing.set(`${selected.name}:${message.uid}`, fail - 1);
        return false;
      }
      const out = [];
      const literals = [];
      if (byUid && !items.some((item) => String(item).toUpperCase() === "UID")) items = ["UID", ...items];
      for (const item of items) {
        const name = String(item).toUpperCase();
        if (name === "UID") out.push(`UID ${message.uid}`);
        else if (name === "FLAGS") out.push(`FLAGS (${[...message.flags].join(" ")})`);
        else if (name === "INTERNALDATE") out.push(`INTERNALDATE ${quote(imapDate(message.date))}`);
        else if (name === "RFC822.SIZE") out.push(`RFC822.SIZE ${message.raw.length}`);
        else if (name.startsWith("BODY")) {
          const peek = name.startsWith("BODY.PEEK");
          const section = String(item).slice(String(item).indexOf("[") + 1, String(item).lastIndexOf("]"));
          let bytes = message.raw;
          if (/^HEADER\.FIELDS/i.test(section)) {
            const names = section.slice(section.indexOf("(") + 1, section.indexOf(")")).split(/\s+/).map((field) => field.toLowerCase());
            const head = message.raw.toString("utf8").split(/\r?\n\r?\n/)[0].replace(/\r?\n(?=[ \t])/g, "\u0000").split(/\r?\n/)
              .filter((line) => names.includes(line.slice(0, line.indexOf(":")).toLowerCase())).map((line) => line.replace(/\u0000/g, "\r\n"));
            bytes = Buffer.from(`${head.join("\r\n")}\r\n\r\n`);
          } else if (section.toUpperCase() === "HEADER") bytes = Buffer.from(`${message.raw.toString("utf8").split(/\r?\n\r?\n/)[0]}\r\n\r\n`);
          if (!peek && !readOnly && !message.flags.has("\\Seen")) { message.flags.add("\\Seen"); out.push(`FLAGS (${[...message.flags].join(" ")})`); }
          out.push(`BODY[${section}] {${bytes.length}}`);
          literals.push(bytes);
          out.push(Symbol.for("literal"));
        } else if (name === "MODSEQ") out.push("MODSEQ (1)");
      }
      // Each literal follows its item on the wire.
      const pieces = [`* ${index} FETCH (`];
      let first = true;
      for (const part of out) {
        if (part === Symbol.for("literal")) { socket.write(pieces.join("")); pieces.length = 0; socket.write("\r\n"); socket.write(literals.shift()); continue; }
        pieces.push(`${first ? "" : " "}${part}`);
        first = false;
      }
      socket.write(`${pieces.join("")})\r\n`);
      return true;
    }

    async function run(parts) {
      const [tag, rawCommand, ...rest] = words(parts);
      let command = String(rawCommand ?? "").toUpperCase();
      let byUid = false;
      if (command === "UID") { byUid = true; command = String(rest.shift()).toUpperCase(); }
      const ok = (text = "done") => send(`${tag} OK ${command} ${text}`);
      const no = (text) => send(`${tag} NO ${text}`);
      const findFolder = (name) => (box ? [...box.folders.values()].find((entry) => entry.name.toUpperCase() === String(name).toUpperCase()) : undefined);
      switch (command) {
        case "CAPABILITY": send("* CAPABILITY IMAP4rev1 UIDPLUS MOVE SPECIAL-USE AUTH=PLAIN"); return ok();
        case "NOOP": return ok();
        case "LOGOUT": send("* BYE Stand-in says goodbye"); ok(); return socket.end();
        case "ID": send('* ID ("name" "stand-in")'); return ok();
        case "LOGIN": {
          const found = accounts.get(String(rest[0]).toLowerCase());
          if (!found || found.password !== String(rest[1])) return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          box = found;
          return ok("logged in");
        }
        case "AUTHENTICATE": {
          const decode = (text) => Buffer.from(String(text), "base64").toString("utf8").split("\u0000");
          let response = rest[1];
          if (!response) {
            send("+ ");
            response = await new Promise((done) => { continuation = done; });
          }
          const [, user, password] = decode(response);
          const found = accounts.get(String(user).toLowerCase());
          if (!found || found.password !== password) return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          box = found;
          return ok("authenticated");
        }
      }
      if (!box) return send(`${tag} BAD Log in first`);
      switch (command) {
        case "NAMESPACE": send('* NAMESPACE (("" "/")) NIL NIL'); return ok();
        case "LIST":
        case "LSUB": {
          // LIST "" "" asks for the hierarchy's delimiter alone (RFC 3501, section 6.3.8).
          const pattern = String(rest.filter((word) => !Array.isArray(word))[1] ?? "*");
          if (pattern === "") { send(`* ${command} (\\Noselect) "/" ""`); return ok(); }
          for (const entry of box.folders.values()) {
            const flags = [entry.specialUse, entry.name === "INBOX" ? "" : "\\HasNoChildren"].filter(Boolean).join(" ");
            send(`* ${command} (${flags}) "/" ${quote(entry.name)}`);
          }
          return ok();
        }
        case "STATUS": {
          const target = findFolder(rest[0]);
          if (!target) return no("No such mailbox");
          const asked = (rest[1] ?? []).map((item) => String(item).toUpperCase());
          const values = { MESSAGES: target.messages.length, UIDNEXT: target.nextUid, UIDVALIDITY: target.uidValidity, UNSEEN: target.messages.filter((message) => !message.flags.has("\\Seen")).length, RECENT: 0 };
          send(`* STATUS ${quote(target.name)} (${asked.map((key) => `${key} ${values[key] ?? 0}`).join(" ")})`);
          return ok();
        }
        case "CREATE": {
          if (findFolder(rest[0])) return no("Exists");
          box.folders.set(String(rest[0]), folder(String(rest[0]), ""));
          return ok();
        }
        case "SELECT":
        case "EXAMINE": {
          const target = findFolder(rest[0]);
          if (!target) return no("No such mailbox");
          selected = target;
          readOnly = command === "EXAMINE";
          send(`* ${target.messages.length} EXISTS`);
          send("* 0 RECENT");
          send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
          send(`* OK [UIDVALIDITY ${target.uidValidity}] UIDs valid`);
          send(`* OK [UIDNEXT ${target.nextUid}] Predicted next UID`);
          return send(`${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${command} done`);
        }
        case "CLOSE":
        case "UNSELECT": selected = undefined; return ok();
        case "IDLE": send("+ idling"); idling = tag; return undefined;
        case "APPEND": {
          const target = findFolder(rest[0]);
          if (!target) return send(`${tag} NO [TRYCREATE] No such mailbox`);
          const raw = rest.at(-1);
          const flags = Array.isArray(rest[1]) ? rest[1] : [];
          const date = typeof rest[rest.length - 2] === "string" && /\d{4}/.test(rest[rest.length - 2]) ? Date.parse(String(rest[rest.length - 2]).replace(/-/g, " ")) : Date.now();
          const made = append(target, Buffer.from(raw), flags, Number.isNaN(date) ? Date.now() : date);
          return send(`${tag} OK [APPENDUID ${target.uidValidity} ${made.uid}] APPEND done`);
        }
      }
      if (!selected) return send(`${tag} BAD Select a mailbox first`);
      switch (command) {
        case "SEARCH": {
          const criteria = rest.filter((word) => !(typeof word === "string" && /^(CHARSET|UTF-8|US-ASCII)$/i.test(word)));
          const found = selected.messages.filter((message) => matches(message, criteria));
          send(`* SEARCH${found.map((message) => ` ${byUid ? message.uid : selected.messages.indexOf(message) + 1}`).join("")}`);
          return ok();
        }
        case "FETCH": {
          fetches++;
          if (holdMs) await new Promise((done) => setTimeout(done, holdMs));
          const items = Array.isArray(rest[1]) ? rest[1] : [rest[1]];
          const expanded = items.flatMap((item) => (String(item).toUpperCase() === "FAST" ? ["FLAGS", "INTERNALDATE", "RFC822.SIZE"] : [item]));
          let failed = false;
          for (const message of uidsIn(rest[0], selected.messages, byUid)) if (!(await fetchOne(message, expanded, byUid))) failed = true;
          return failed ? no("Some messages could not be read") : ok();
        }
        case "STORE": {
          if (readOnly) return no("Mailbox is read-only");
          const mode = String(rest[1]).toUpperCase();
          const flags = [rest[2]].flat().map(String);
          for (const message of uidsIn(rest[0], selected.messages, byUid)) {
            if (mode.startsWith("+")) flags.forEach((flag) => message.flags.add(flag));
            else if (mode.startsWith("-")) flags.forEach((flag) => message.flags.delete(flag));
            else message.flags = new Set(flags);
            if (!mode.includes(".SILENT")) send(`* ${selected.messages.indexOf(message) + 1} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(" ")}))`);
          }
          return ok();
        }
        case "COPY":
        case "MOVE": {
          if (readOnly && command === "MOVE") return no("Mailbox is read-only");
          const target = findFolder(rest[1]);
          if (!target) return send(`${tag} NO [TRYCREATE] No such mailbox`);
          const moving = uidsIn(rest[0], selected.messages, byUid);
          const made = moving.map((message) => append(target, message.raw, [...message.flags], message.date));
          send(`* OK [COPYUID ${target.uidValidity} ${moving.map((message) => message.uid).join(",")} ${made.map((message) => message.uid).join(",")}] Done`);
          if (command === "MOVE") {
            for (const message of moving) {
              send(`* ${selected.messages.indexOf(message) + 1} EXPUNGE`);
              selected.messages.splice(selected.messages.indexOf(message), 1);
            }
          }
          return ok();
        }
        case "EXPUNGE": {
          if (readOnly) return no("Mailbox is read-only");
          const gone = selected.messages.filter((message) => message.flags.has("\\Deleted") && (!byUid || uidsIn(rest[0], [message], true).length));
          for (const message of gone) { send(`* ${selected.messages.indexOf(message) + 1} EXPUNGE`); selected.messages.splice(selected.messages.indexOf(message), 1); }
          return ok();
        }
        default:
          return send(`${tag} BAD ${command} is not known to the stand-in`);
      }
    }
  }

  // ---- SMTP ----
  function smtpSession(socket) {
    let user;
    let from;
    let to = [];
    let data;
    let buffer = "";
    let waiting;
    const send = (line) => socket.write(`${line}\r\n`);
    send("220 stand-in ESMTP ready");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        if (data !== undefined) {
          // The message ends with a line holding one dot, which may come in a later chunk than its start.
          data += buffer;
          buffer = "";
          const end = `\r\n${data}`.indexOf("\r\n.\r\n");
          if (end < 0) return;
          buffer = data.slice(end + 3);
          const raw = Buffer.from(`\r\n${data.slice(0, end)}`.replace(/\r\n\.\./g, "\r\n.").slice(2), "latin1");
          data = undefined;
          for (const recipient of to) {
            const target = accounts.get(recipient.toLowerCase());
            if (target) append(target.folders.get("INBOX"), raw, [], Date.now());
          }
          send("250 2.0.0 Accepted");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (waiting) { waiting(line); continue; }
        const [verb, ...args] = line.split(" ");
        const word = verb.toUpperCase();
        if (word === "EHLO" || word === "HELO") { send("250-stand-in"); send("250-AUTH PLAIN LOGIN"); send("250 8BITMIME"); }
        else if (word === "AUTH") {
          const method = args[0]?.toUpperCase();
          const check = (name, password) => {
            const found = accounts.get(String(name).toLowerCase());
            if (found && found.password === password) { user = found; send("235 2.7.0 Authenticated"); } else send("535 5.7.8 Authentication credentials invalid");
          };
          if (method === "PLAIN") {
            const finish = (text) => { const [, name, password] = Buffer.from(text, "base64").toString().split("\u0000"); check(name, password); };
            if (args[1]) finish(args[1]); else { send("334 "); waiting = (text) => { waiting = undefined; finish(text); }; }
          } else if (method === "LOGIN") {
            send("334 VXNlcm5hbWU6");
            waiting = (name) => { send("334 UGFzc3dvcmQ6"); waiting = (password) => { waiting = undefined; check(Buffer.from(name, "base64").toString(), Buffer.from(password, "base64").toString()); }; };
          } else send("504 5.5.4 Unknown mechanism");
        } else if (word === "MAIL") {
          if (!user) { send("530 5.7.0 Authentication required"); continue; }
          from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          if (from.toLowerCase() !== user.address.toLowerCase()) { send(`553 5.7.1 ${user.address} may not send as ${from}`); from = undefined; continue; }
          to = [];
          send("250 2.1.0 OK");
        } else if (word === "RCPT") { to.push(/<([^>]*)>/.exec(line)?.[1] ?? ""); send("250 2.1.5 OK"); }
        else if (word === "DATA") { if (!from || !to.length) { send("503 5.5.1 Need MAIL and RCPT"); continue; } data = ""; send("354 End data with <CR><LF>.<CR><LF>"); }
        else if (word === "RSET") { from = undefined; to = []; send("250 2.0.0 OK"); }
        else if (word === "NOOP") send("250 2.0.0 OK");
        else if (word === "QUIT") { send("221 2.0.0 Bye"); socket.end(); return; }
        else send("502 5.5.2 Not implemented");
      }
    });
  }

  function state(address) {
    const box = accounts.get(address.toLowerCase());
    if (!box) return undefined;
    return [...box.folders.values()].map((entry) => ({
      name: entry.name, specialUse: entry.specialUse, uidValidity: entry.uidValidity,
      messages: entry.messages.map((message) => ({ uid: message.uid, flags: [...message.flags].sort(), date: message.date, messageId: headerOf(message.raw, "Message-ID"), subject: headerOf(message.raw, "Subject") })),
    }));
  }

  async function control(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(request.url, "http://standin");
    const json = (status, value) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
    switch (url.pathname) {
      case "/stub/reset": reset(); return json(200, {});
      case "/stub/account": account(input.address, input.password, input.folders ?? []); return json(200, state(input.address));
      case "/stub/state": { const found = state(url.searchParams.get("address") ?? ""); return found ? json(200, found) : json(404, {}); }
      case "/stub/password": { const found = accounts.get(String(input.address).toLowerCase()); if (found) found.password = input.password; return json(found ? 200 : 404, {}); }
      case "/stub/fail": failing.set(`${input.folder}:${input.uid}`, input.times ?? 1); return json(200, {});
      case "/stub/hold": holdMs = input.ms ?? 0; return json(200, {});
      case "/stub/fetches": return json(200, { fetches });
      case "/stub/add": {
        const found = accounts.get(String(input.address).toLowerCase());
        const target = found && [...found.folders.values()].find((entry) => entry.name === input.folder);
        if (!target) return json(404, {});
        return json(200, { uid: append(target, Buffer.from(input.raw), input.flags ?? [], input.date ?? Date.now()).uid });
      }
      default: return json(404, {});
    }
  }

  return { imapSession, smtpSession, control, account, state, reset };
}

/** Starts the stand-in on free ports of the machine itself. */
export async function startMailStandin() {
  const standin = createMailStandin();
  const sockets = new Set();
  const track = (handler) => (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => undefined); handler(socket); };
  const imap = createTcp(track(standin.imapSession));
  const smtp = createTcp(track(standin.smtpSession));
  const http = createHttp((request, response) => { standin.control(request, response).catch((error) => { response.writeHead(500); response.end(String(error)); }); });
  const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
  const ports = { imap: await listen(imap), smtp: await listen(smtp), control: await listen(http) };
  return {
    ...ports, standin,
    stub: (path, input) => fetch(`http://127.0.0.1:${ports.control}/stub/${path}`, { method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined }).then((answer) => answer.json()),
    close: async () => { for (const socket of sockets) socket.destroy(); await Promise.all([imap, smtp, http].map((server) => new Promise((done) => server.close(done)))); },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startMailStandin();
  process.stdout.write(`${JSON.stringify({ imap: started.imap, smtp: started.smtp, control: started.control })}\n`);
  process.on("SIGTERM", () => started.close().then(() => process.exit(0)));
}
