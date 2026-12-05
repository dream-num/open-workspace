import { connect as connectTcp, isIP, type LookupFunction, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import type { MailSecurity } from "@open-workspace/mail-contracts";

/*
 * The few IMAP4rev1 commands Mail uses (RFC 3501; LIST's special-use marks, RFC 6154), over node:net and node:tls
 * with no library (E3): signing in with a password for applications or with an OAuth token (AUTHENTICATE OAUTHBEARER,
 * RFC 7628, or XOAUTH2, Google's and Microsoft's), listing and selecting folders, searching,
 * fetching messages whole or their start, setting \Seen and appending a sent message. One command at a time; optional IDLE,
 * no CONDSTORE, no compression. Responses are read with their literals, so a message's bytes come as they are.
 */

export interface ImapServer { host: string; port: number; security: MailSecurity; lookup?: LookupFunction }
/** An IMAP or SMTP server refused the user name or the password. */
export class SignInRefused extends Error {}
/** A server did not answer, or broke the connection. */
export class ServerUnreachable extends Error {}
/** A server offers no OAuth sign-in (neither OAUTHBEARER nor XOAUTH2) to sign in to with a token. */
export class OAuthUnsupported extends Error {}

/** What a mailbox is signed in to with: its password for applications, or an OAuth access token. */
export type ImapSecret = string | { token: string };

/** The SASL mechanisms that carry an OAuth token, the standard one first. */
export type OAuthMechanism = "OAUTHBEARER" | "XOAUTH2";
/** Picks the mechanism a server offers, from its AUTH= capabilities or EHLO's AUTH line, in upper case. */
export function oauthMechanism(offered: string[]): OAuthMechanism | undefined {
  return offered.includes("OAUTHBEARER") ? "OAUTHBEARER" : offered.includes("XOAUTH2") ? "XOAUTH2" : undefined;
}
/**
 * The client's first message, base64: OAUTHBEARER's GS2 header with the user and the host (RFC 7628, 3.1), or
 * XOAUTH2's user and bearer token (developers.google.com/gmail/imap/xoauth2-protocol). Never logged.
 */
export function oauthResponse(mechanism: OAuthMechanism, user: string, token: string, server: { host: string; port: number }): string {
  const text = mechanism === "OAUTHBEARER"
    ? `n,a=${user.replace(/=/g, "=3D").replace(/,/g, "=2C")},\u0001host=${server.host}\u0001port=${server.port}\u0001auth=Bearer ${token}\u0001\u0001`
    : `user=${user}\u0001auth=Bearer ${token}\u0001\u0001`;
  return Buffer.from(text, "utf8").toString("base64");
}
/**
 * What a client answers a server's error challenge with before the server says NO: OAUTHBEARER's dummy %x01
 * (RFC 7628, 3.2.3), XOAUTH2's empty line.
 */
export const oauthAbort = (mechanism: OAuthMechanism) => mechanism === "OAUTHBEARER" ? "AQ==" : "";

/** One value of a response: an atom or a string, NIL, a literal's bytes, or a parenthesized list. */
export type ImapValue = string | null | Buffer | ImapValue[];
interface Response { line: string; literals: Buffer[] }

const LITERAL = /\{(\d+)\+?\}$/;
const TIMEOUT_MS = 20_000;

/** Opens a connection as the server's security asks: TLS at once, plain then STARTTLS, or plain on this machine. */
export async function openSocket(server: ImapServer, greeting: (socket: Socket | TLSSocket) => Promise<void>, upgrade: (socket: Socket) => Promise<void>, timeoutMs = TIMEOUT_MS): Promise<Socket | TLSSocket> {
  const sni = isIP(server.host.replace(/^\[|\]$/g, "")) ? {} : { servername: server.host };
  const opened = await new Promise<Socket | TLSSocket>((resolve, reject) => {
    const socket = server.security === "tls"
      ? connectTls({ host: server.host, port: server.port, ...sni, ...(server.lookup ? { lookup: server.lookup } : {}) })
      : connectTcp({ host: server.host, port: server.port, ...(server.lookup ? { lookup: server.lookup } : {}) });
    const fail = (error: Error) => reject(new ServerUnreachable(`${server.host}:${server.port} does not answer: ${error.message}`));
    socket.once("error", fail);
    socket.once(server.security === "tls" ? "secureConnect" : "connect", () => { socket.off("error", fail); resolve(socket); });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("no answer in time")));
  });
  await greeting(opened);
  if (server.security !== "starttls") return opened;
  await upgrade(opened);
  return new Promise<TLSSocket>((resolve, reject) => {
    const secured = connectTls({ socket: opened, ...sni });
    secured.once("error", (error) => reject(new ServerUnreachable(`${server.host} refused TLS: ${error.message}`)));
    secured.once("secureConnect", () => { secured.setTimeout(timeoutMs, () => secured.destroy(new Error("no answer in time"))); resolve(secured); });
  });
}

/** A string as IMAP takes it: quoted when it can be, a literal when it holds what a quoted string cannot. */
export function astring(value: string): string | Buffer {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(value) ? `"${value.replace(/[\\"]/g, "\\$&")}"` : Buffer.from(value, "utf8");
}

/** Reads one response's values. Literals stand in the line as \u0000<index>\u0000. */
export function tokens(response: Response): ImapValue[] {
  const text = response.line;
  let at = 0;
  const list = (): ImapValue[] => {
    const found: ImapValue[] = [];
    while (at < text.length) {
      const character = text[at];
      if (character === " ") { at++; continue; }
      if (character === ")") { at++; return found; }
      if (character === "(") { at++; found.push(list()); continue; }
      if (character === "\"") {
        let value = "";
        at++;
        while (at < text.length && text[at] !== "\"") { if (text[at] === "\\") at++; value += text[at++]; }
        at++;
        found.push(value);
        continue;
      }
      if (character === "\u0000") {
        const end = text.indexOf("\u0000", at + 1);
        found.push(response.literals[Number(text.slice(at + 1, end))]);
        at = end + 1;
        continue;
      }
      let end = at;
      // An atom such as BODY[]<0> keeps its brackets; a bracket's contents may hold spaces (a response code).
      let depth = 0;
      while (end < text.length && (depth > 0 || !" ()\"\u0000".includes(text[end]))) {
        if (text[end] === "[") depth++;
        if (text[end] === "]") depth--;
        end++;
      }
      const atom = text.slice(at, end);
      found.push(atom.toUpperCase() === "NIL" ? null : atom);
      at = end;
    }
    return found;
  };
  return list();
}

export interface ImapFolder { name: string; flags: string[] }

export class ImapSession {
  readonly #socket: Socket | TLSSocket;
  #buffer = Buffer.alloc(0);
  #waiting: ((response: Response | Error) => void)[] = [];
  #ready: (Response | Error)[] = [];
  #tag = 0;
  #closed = false;

  constructor(socket: Socket | TLSSocket) {
    this.#socket = socket;
    socket.on("data", this.#data);
    socket.on("error", this.#end);
    socket.on("close", this.#closedNow);
  }

  readonly #data = (chunk: Buffer) => { this.#buffer = Buffer.concat([this.#buffer, chunk]); this.#drain(); };
  readonly #end = (error?: Error) => {
    this.#closed = true;
    this.#deliver(new ServerUnreachable(error ? `The server broke the connection: ${error.message}` : "The server closed the connection."));
  };
  readonly #closedNow = () => this.#end();

  /** Stops reading the socket, which TLS takes over after STARTTLS. */
  release() {
    this.#socket.off("data", this.#data);
    this.#socket.off("error", this.#end);
    this.#socket.off("close", this.#closedNow);
  }

  #deliver(item: Response | Error) {
    const next = this.#waiting.shift();
    if (next) next(item);
    else this.#ready.push(item);
  }

  /** Takes every complete response out of what came, a literal's bytes with it. */
  #drain() {
    for (;;) {
      let line = "";
      const literals: Buffer[] = [];
      let at = 0;
      let complete = false;
      for (;;) {
        const end = this.#buffer.indexOf("\r\n", at);
        if (end < 0) break;
        const piece = this.#buffer.subarray(at, end).toString("utf8");
        const literal = LITERAL.exec(piece);
        if (!literal) { line += piece; at = end + 2; complete = true; break; }
        const size = Number(literal[1]);
        if (this.#buffer.length < end + 2 + size) break;
        line += `${piece.slice(0, literal.index)}\u0000${literals.length}\u0000`;
        literals.push(Buffer.from(this.#buffer.subarray(end + 2, end + 2 + size)));
        at = end + 2 + size;
      }
      if (!complete) return;
      this.#buffer = this.#buffer.subarray(at);
      this.#deliver({ line, literals });
    }
  }

  #next(): Promise<Response> {
    const ready = this.#ready.shift();
    if (ready) return ready instanceof Error ? Promise.reject(ready) : Promise.resolve(ready);
    if (this.#closed) return Promise.reject(new ServerUnreachable("The IMAP server closed the connection."));
    return new Promise((resolve, reject) => this.#waiting.push((item) => item instanceof Error ? reject(item) : resolve(item)));
  }

  /** The server's first line: OK to go on, PREAUTH, or BYE. */
  async greeting() {
    const first = await this.#next();
    if (/^\* BYE/i.test(first.line)) throw new ServerUnreachable(`The IMAP server would not talk: ${first.line.slice(6)}`);
  }

  /**
   * Runs a command made of text and literals, waiting for the server's go-ahead before each literal, and answers its
   * untagged responses. A NO or BAD throws with what the server said.
   */
  async run(...parts: (string | Buffer)[]): Promise<Response[]> {
    return (await this.#command(parts)).untagged;
  }

  async #command(parts: (string | Buffer)[]): Promise<{ untagged: Response[]; status: string }> {
    const tag = `w${++this.#tag}`;
    const untagged: Response[] = [];
    let pending = `${tag} `;
    for (const part of parts) {
      if (typeof part === "string") { pending += part; continue; }
      this.#socket.write(`${pending}{${part.byteLength}}\r\n`);
      pending = "";
      for (;;) {
        const answer = await this.#next();
        if (answer.line.startsWith("+")) break;
        if (answer.line.startsWith(`${tag} `)) throw new Error(`The IMAP server refused: ${answer.line.slice(tag.length + 1)}`);
        untagged.push(answer);
      }
      this.#socket.write(part);
    }
    this.#socket.write(`${pending}\r\n`);
    for (;;) {
      const answer = await this.#next();
      if (!answer.line.startsWith(`${tag} `)) { untagged.push(answer); continue; }
      const status = answer.line.slice(tag.length + 1);
      if (/^OK/i.test(status)) return { untagged, status };
      const error = new Error(status.replace(/^(NO|BAD)\s*/i, ""));
      (error as Error & { status?: string }).status = status.slice(0, 3).trim().toUpperCase();
      throw error;
    }
  }

  async idle(signal: AbortSignal, listening: () => void, changed: () => void) {
    signal.throwIfAborted();
    const stop = () => this.destroy();
    signal.addEventListener("abort", stop, { once: true });
    const tag = `w${++this.#tag}`;
    try {
      this.#socket.write(`${tag} IDLE\r\n`);
      for (;;) {
        const { line } = await this.#next();
        if (line.startsWith("+")) {
          // Renew even on a busy socket before the 29-minute RFC 2177 limit.
          this.#socket.setTimeout(0);
          listening();
        } else if (/^\* \d+ EXISTS\b/i.test(line)) changed();
        else if (line.startsWith(`${tag} `) || /^\* BYE\b/i.test(line)) return;
      }
    } finally {
      signal.removeEventListener("abort", stop);
      this.destroy();
    }
  }

  async login(user: string, password: string) {
    try {
      await this.run("LOGIN ", ...spaced([astring(user), astring(password)]));
    } catch (error) {
      if (error instanceof ServerUnreachable) throw error;
      // Whatever the server says about a refused sign-in is not repeated: it may echo what it was given.
      throw new SignInRefused("The IMAP server refused the user name or the password.");
    }
  }

  /** The server's capabilities, in upper case. */
  async capabilities(): Promise<string[]> {
    const found: string[] = [];
    for (const response of await this.run("CAPABILITY")) {
      if (/^\* CAPABILITY /i.test(response.line)) found.push(...response.line.slice(13).trim().split(/\s+/).map((entry) => entry.toUpperCase()));
    }
    return found;
  }

  /**
   * Signs in with an OAuth token by AUTHENTICATE (RFC 3501, 6.2.2): OAUTHBEARER where the server offers it, else
   * XOAUTH2, with the first message in the command where it takes one (SASL-IR, RFC 4959). A refused token is answered
   * with an error challenge, to which the client answers so that the server can say NO.
   */
  async authenticate(server: { host: string; port: number }, user: string, token: string) {
    const offered = await this.capabilities();
    const mechanism = oauthMechanism(offered.filter((entry) => entry.startsWith("AUTH=")).map((entry) => entry.slice(5)));
    if (!mechanism) throw new OAuthUnsupported("The IMAP server offers no OAuth sign-in (AUTH=OAUTHBEARER or AUTH=XOAUTH2).");
    const initial = oauthResponse(mechanism, user, token, server);
    const inline = offered.includes("SASL-IR");
    const tag = `w${++this.#tag}`;
    this.#socket.write(`${tag} AUTHENTICATE ${mechanism}${inline ? ` ${initial}` : ""}\r\n`);
    let sent = inline;
    for (;;) {
      const answer = await this.#next();
      if (answer.line.startsWith("+")) {
        this.#socket.write(`${sent ? oauthAbort(mechanism) : initial}\r\n`);
        sent = true;
        continue;
      }
      if (!answer.line.startsWith(`${tag} `)) continue;
      if (/^OK/i.test(answer.line.slice(tag.length + 1))) return;
      // What the server says of a refused token is not repeated.
      throw new SignInRefused("The IMAP server refused the sign-in.");
    }
  }

  async list(): Promise<ImapFolder[]> {
    const found: ImapFolder[] = [];
    for (const response of await this.run("LIST \"\" \"*\"")) {
      const values = tokens(response);
      if (values[0] !== "*" || String(values[1]).toUpperCase() !== "LIST") continue;
      const flags = (values[2] as ImapValue[] ?? []).map((flag) => String(flag).toLowerCase());
      const name = values[4];
      if (name === null || name === undefined) continue;
      found.push({ name: Buffer.isBuffer(name) ? name.toString("utf8") : String(name), flags });
    }
    return found;
  }

  async counts(folder: string): Promise<{ total: number; unread: number }> {
    for (const response of await this.run("STATUS ", astring(folder), " (MESSAGES UNSEEN)")) {
      const values = tokens(response);
      if (values[0] !== "*" || String(values[1]).toUpperCase() !== "STATUS" || !Array.isArray(values[3])) continue;
      const items = values[3].map(value => String(value).toUpperCase());
      const total = items.indexOf("MESSAGES"), unread = items.indexOf("UNSEEN");
      if (total >= 0 && unread >= 0 && /^\d+$/.test(items[total + 1]) && /^\d+$/.test(items[unread + 1])) return { total: Number(items[total + 1]), unread: Number(items[unread + 1]) };
    }
    throw new ServerUnreachable("The IMAP server did not report the folder counts.");
  }

  /** Selects a folder and answers its UIDVALIDITY. */
  async select(folder: string): Promise<string> {
    const responses = await this.run("SELECT ", astring(folder));
    for (const response of responses) {
      const match = /\[UIDVALIDITY (\d+)\]/i.exec(response.line);
      if (match) return match[1];
    }
    return "0";
  }

  /** UIDs that match a search, in the order the server gave them. */
  async search(criteria: (string | Buffer)[]): Promise<number[]> {
    const hasLiteral = criteria.some((part) => Buffer.isBuffer(part));
    const responses = await this.run(`UID SEARCH ${hasLiteral ? "CHARSET UTF-8 " : ""}`, ...(criteria.length ? spaced(criteria) : ["ALL"]));
    return responses.flatMap((response) => /^\* SEARCH/i.test(response.line) ? response.line.slice(8).trim().split(/\s+/).filter(Boolean).map(Number) : []);
  }

  /** Fetches items of messages by UID: each message's items by their names in upper case. */
  async fetch(uids: number[], items: string): Promise<Map<string, ImapValue>[]> {
    if (!uids.length) return [];
    const answers: Map<string, ImapValue>[] = [];
    for (const response of await this.run(`UID FETCH ${uids.join(",")} (${items})`)) {
      const values = tokens(response);
      if (values[0] !== "*" || String(values[2]).toUpperCase() !== "FETCH" || !Array.isArray(values[3])) continue;
      const pairs = values[3];
      const map = new Map<string, ImapValue>();
      for (let index = 0; index + 1 < pairs.length; index += 2) map.set(String(pairs[index]).toUpperCase(), pairs[index + 1]);
      answers.push(map);
    }
    return answers;
  }

  async store(uids: number[], add: boolean, flag: string) {
    if (uids.length) await this.run(`UID STORE ${uids.join(",")} ${add ? "+" : "-"}FLAGS.SILENT (${flag})`);
  }

  async append(folder: string, flags: string, message: Buffer, replace?: number): Promise<{ validity: string; uid: number } | undefined> {
    const command = replace === undefined ? "APPEND " : `UID REPLACE ${replace} `;
    const { status, untagged } = await this.#command([command, astring(folder), ` (${flags}) `, message]);
    // UIDPLUS returns APPENDUID on completion. REPLACE may send it in an untagged OK (RFC 8508).
    for (const line of [status, ...untagged.map(answer => answer.line)]) {
      const assigned = /\[APPENDUID (\d+) (\d+)\]/i.exec(line);
      if (assigned) return { validity: assigned[1], uid: Number(assigned[2]) };
    }
  }

  async logout() {
    if (this.#closed) return;
    await this.run("LOGOUT").catch(() => undefined);
    this.#socket.destroy();
  }

  destroy() { this.#socket.destroy(); }
}

/** Parts with a space between each, as a command lists its arguments. */
function spaced(parts: (string | Buffer)[]): (string | Buffer)[] {
  return parts.flatMap((part, index) => index ? [" ", part] : [part]);
}

/**
 * Connects and signs in, with a password or an OAuth token. A refused sign-in throws SignInRefused; one that does not
 * answer, ServerUnreachable; a server with no OAuth sign-in, OAuthUnsupported.
 */
export async function imapSession(server: ImapServer, user: string, secret: ImapSecret, timeoutMs = TIMEOUT_MS): Promise<ImapSession> {
  let session: ImapSession | undefined;
  const socket = await openSocket(server, async (plain) => { session = new ImapSession(plain); await session.greeting(); }, async () => {
    await session!.run("STARTTLS");
    // The plain session lets go of the socket, which TLS now wraps.
    session!.release();
  }, timeoutMs);
  if (server.security === "starttls") session = new ImapSession(socket);
  try {
    if (typeof secret === "string") await session!.login(user, secret);
    else await session!.authenticate(server, user, secret.token);
  } catch (error) {
    session!.destroy();
    throw error;
  }
  return session!;
}

/** A date as IMAP's SEARCH takes it (RFC 3501, date): 1-Jan-2024. */
export function searchDate(time: number): string {
  const date = new Date(time);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${date.getUTCDate()}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}
