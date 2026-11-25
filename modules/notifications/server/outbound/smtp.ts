import { randomUUID } from "node:crypto";
import { connect as connectPlain, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";

/*
 * Handing a message to an SMTP relay (RFC 5321; submission, RFC 6409; AUTH PLAIN and LOGIN, RFC 4954; STARTTLS,
 * RFC 3207; implicit TLS, RFC 8314) over node:net and node:tls, with no library, and writing the message it carries
 * (RFC 5322, MIME, RFC 2045 to 2047). The workspace's own mail is one message to one address, so this is all it needs.
 *
 * A refusal says whether trying again could help: a 4xx reply, a broken connection or a timeout is temporary, a 5xx
 * reply is not. What the relay says about a refused sign-in is not repeated, since it may echo what it was given.
 */

export type SmtpSecurity = "starttls" | "tls" | "none";

export interface SmtpRelay {
  host: string;
  port: number;
  security: SmtpSecurity;
  user?: string;
  password?: string;
  /** How long one step may take, in milliseconds. */
  timeoutMs?: number;
}

/** Why a message was not handed over. `temporary`: another attempt later may succeed. */
export class SmtpRefusal extends Error {
  readonly temporary: boolean;
  constructor(message: string, temporary: boolean) {
    super(message);
    this.name = "SmtpRefusal";
    this.temporary = temporary;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/** Whether a host is this machine, the only place a relay is reached without TLS: credentials would travel in the clear. */
export const isLoopback = (host: string) => LOOPBACK.has(host.trim().toLowerCase());

interface Reply { code: number; text: string; lines: string[] }

class Conversation {
  #socket: Socket | TLSSocket;
  #buffer = "";
  #lines: string[] = [];
  #waiting: (() => void) | undefined;
  #failure: Error | undefined;
  readonly #timeoutMs: number;

  constructor(socket: Socket | TLSSocket, timeoutMs: number) {
    this.#timeoutMs = timeoutMs;
    this.#socket = socket;
    this.#attach(socket);
  }
  readonly #data = (chunk: Buffer) => {
    this.#buffer += chunk.toString("utf8");
    let at: number;
    while ((at = this.#buffer.indexOf("\r\n")) >= 0) { this.#lines.push(this.#buffer.slice(0, at)); this.#buffer = this.#buffer.slice(at + 2); }
    this.#waiting?.();
  };
  readonly #error = (error: Error) => { this.#failure = new SmtpRefusal(`The relay could not be reached: ${error.message}`, true); this.#waiting?.(); };
  readonly #close = () => { this.#failure ??= new SmtpRefusal("The relay closed the connection.", true); this.#waiting?.(); };
  readonly #timeout = () => { this.#failure = new SmtpRefusal("The relay did not answer in time.", true); this.#socket.destroy(); this.#waiting?.(); };
  #attach(socket: Socket | TLSSocket) {
    socket.setTimeout(this.#timeoutMs);
    socket.on("data", this.#data);
    socket.on("error", this.#error);
    socket.on("close", this.#close);
    socket.on("timeout", this.#timeout);
  }
  #detach() {
    this.#socket.off("data", this.#data);
    this.#socket.off("error", this.#error);
    this.#socket.off("close", this.#close);
    this.#socket.off("timeout", this.#timeout);
  }

  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      while (!this.#lines.length) {
        if (this.#failure) throw this.#failure;
        await new Promise<void>((resolve) => { this.#waiting = resolve; });
        this.#waiting = undefined;
      }
      const line = this.#lines.shift()!;
      lines.push(line);
      if (line[3] !== "-") return { code: Number(line.slice(0, 3)), text: lines.map((entry) => entry.slice(4)).join(" "), lines };
    }
  }
  async say(command: string): Promise<Reply> {
    this.#socket.write(`${command}\r\n`);
    return this.reply();
  }
  /** Goes on over TLS on the same connection, after the relay agreed to STARTTLS. */
  async secure(host: string) {
    this.#detach();
    const plain = this.#socket;
    const secured = connectTls({ socket: plain, servername: isLoopback(host) ? undefined : host });
    await new Promise<void>((resolve, reject) => {
      secured.once("secureConnect", resolve);
      secured.once("error", (error) => reject(new SmtpRefusal(`TLS with the relay failed: ${error.message}`, true)));
    });
    this.#socket = secured;
    this.#lines = [];
    this.#buffer = "";
    this.#attach(secured);
  }
  quit() { this.#socket.write("QUIT\r\n"); this.#socket.end(); }
  destroy() { this.#socket.destroy(); }
}

/** A reply that is not what was wanted, as a refusal that says whether trying again could help. */
const refused = (reply: Reply, what: string) => new SmtpRefusal(`The relay refused ${what}: ${reply.code} ${reply.text}`.trim(), reply.code < 500);
const expect = (reply: Reply, wanted: (code: number) => boolean, what: string) => {
  if (!wanted(reply.code)) throw refused(reply, what);
  return reply;
};

async function open(relay: SmtpRelay, timeoutMs: number): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => reject(new SmtpRefusal(`The relay could not be reached: ${error.message}`, true));
    const socket = relay.security === "tls"
      ? connectTls({ host: relay.host, port: relay.port, servername: isLoopback(relay.host) ? undefined : relay.host }, () => resolve(socket))
      : connectPlain({ host: relay.host, port: relay.port }, () => resolve(socket));
    socket.setTimeout(timeoutMs, () => { socket.destroy(); reject(new SmtpRefusal("The relay did not answer in time.", true)); });
    socket.once("error", fail);
  });
}

/** Hands one message to the relay: signs in where a user is given, then the envelope, then the message. */
export async function smtpSubmit(relay: SmtpRelay, envelope: { from: string; to: string }, message: Buffer): Promise<void> {
  if (relay.security === "none" && !isLoopback(relay.host)) throw new SmtpRefusal("Without TLS a relay is reached only on this machine: choose STARTTLS or TLS.", false);
  const timeoutMs = relay.timeoutMs ?? 30_000;
  const conversation = new Conversation(await open(relay, timeoutMs), timeoutMs);
  try {
    expect(await conversation.reply(), (code) => code === 220, "the connection");
    let offered = expect(await conversation.say(`EHLO ${helloName}`), (code) => code === 250, "EHLO");
    if (relay.security === "starttls") {
      if (!offered.lines.some((line) => /^250[- ]STARTTLS\b/i.test(line))) throw new SmtpRefusal(`${relay.host} does not offer STARTTLS: choose TLS, or another relay.`, false);
      expect(await conversation.say("STARTTLS"), (code) => code === 220, "STARTTLS");
      await conversation.secure(relay.host);
      offered = expect(await conversation.say(`EHLO ${helloName}`), (code) => code === 250, "EHLO");
    }
    if (relay.user) {
      const auth = offered.lines.find((line) => /^250[- ]AUTH[ =]/i.test(line))?.toUpperCase() ?? "";
      let answer: Reply;
      if (auth.includes("PLAIN") || !auth.includes("LOGIN")) {
        answer = await conversation.say(`AUTH PLAIN ${Buffer.from(`\u0000${relay.user}\u0000${relay.password ?? ""}`, "utf8").toString("base64")}`);
      } else {
        expect(await conversation.say("AUTH LOGIN"), (code) => code === 334, "AUTH LOGIN");
        expect(await conversation.say(Buffer.from(relay.user, "utf8").toString("base64")), (code) => code === 334, "the user name");
        answer = await conversation.say(Buffer.from(relay.password ?? "", "utf8").toString("base64"));
      }
      if (answer.code !== 235) throw new SmtpRefusal(`The relay refused the user name or the password (${answer.code}).`, answer.code < 500);
    }
    expect(await conversation.say(`MAIL FROM:<${envelope.from}>`), (code) => code === 250, "the sender");
    expect(await conversation.say(`RCPT TO:<${envelope.to}>`), (code) => code === 250 || code === 251, "the recipient");
    expect(await conversation.say("DATA"), (code) => code === 354, "DATA");
    expect(await conversation.say(dotted(message)), (code) => code === 250, "the message");
    conversation.quit();
  } catch (error) {
    conversation.destroy();
    throw error;
  }
}

const helloName = "open-workspace.invalid";

/** Lines starting with a dot get another (RFC 5321, 4.5.2); the message ends with a lone dot, which `say` follows with its line end. */
function dotted(message: Buffer): string {
  const text = message.toString("latin1").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  return `${text.endsWith("\r\n") ? text.slice(0, -2) : text}\r\n.`;
}

/** A header's text: as it is when it is plain ASCII, otherwise as UTF-8 encoded words (RFC 2047). */
function encodedWords(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let word = "";
  // Each word holds whole characters and stays under 75 characters encoded (RFC 2047, 2).
  for (const character of text) {
    if (Buffer.byteLength(word + character, "utf8") > 45) { words.push(word); word = ""; }
    word += character;
  }
  if (word) words.push(word);
  return words.map((entry) => `=?UTF-8?B?${Buffer.from(entry, "utf8").toString("base64")}?=`).join("\r\n ");
}
/** A display name as a phrase: quoted where it holds anything but atoms, encoded where it is not ASCII. */
const phrase = (name: string) => /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, (found) => `\\${found}`)}"` : encodedWords(name);
const base64Lines = (text: string) => (Buffer.from(text, "utf8").toString("base64").match(/.{1,76}/g) ?? [""]).join("\r\n");

export interface MailMessage {
  from: { address: string; name?: string };
  to: string;
  subject: string;
  text: string;
  language?: string;
  calendar?: { method: string; content: string };
  /** The domain the Message-ID is made at: the sender's. */
  domain?: string;
  date?: Date;
}

/**
 * The message as the relay takes it: plain text in UTF-8, beside an iCalendar part where there is one (as mail
 * programs expect an invitation), marked as sent automatically (RFC 3834) so that nobody's auto-reply answers it.
 */
export function writeMessage(message: MailMessage): Buffer {
  const domain = message.domain ?? message.from.address.split("@").pop() ?? "open-workspace.invalid";
  const headers = [
    `From: ${message.from.name ? `${phrase(message.from.name)} ` : ""}<${message.from.address}>`,
    `To: <${message.to}>`,
    `Subject: ${encodedWords(message.subject.replace(/[\r\n]+/g, " "))}`,
    `Date: ${(message.date ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Auto-Submitted: auto-generated",
    ...(message.language ? [`Content-Language: ${message.language}`] : []),
  ];
  const text = ["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", base64Lines(message.text)];
  if (!message.calendar) return Buffer.from([...headers, ...text, ""].join("\r\n"), "utf8");
  const boundary = `ow-${randomUUID()}`;
  return Buffer.from([
    ...headers, `Content-Type: multipart/alternative; boundary="${boundary}"`, "",
    `--${boundary}`, ...text,
    `--${boundary}`, `Content-Type: text/calendar; charset=UTF-8; method=${message.calendar.method}`, "Content-Transfer-Encoding: base64", "", base64Lines(message.calendar.content),
    `--${boundary}--`, "",
  ].join("\r\n"), "utf8");
}
