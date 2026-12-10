import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type { RecipientOutcome } from "@open-workspace/mail-contracts";
import { OAuthUnsupported, oauthAbort, oauthMechanism, oauthResponse, openSocket, ServerUnreachable, SignInRefused, type ImapSecret, type ImapServer } from "./imap-client.ts";

/*
 * Submitting a message by SMTP (RFC 5321, RFC 6409; AUTH PLAIN and LOGIN, RFC 4954, or with an OAuth token by
 * OAUTHBEARER, RFC 7628, or XOAUTH2; STARTTLS, RFC 3207) over node:net
 * and node:tls with no library (E3). Each recipient is answered as the server took it, so a send says who was refused
 * and why (MAIL-021). The message is written by mime.ts; Bcc travels only in the envelope.
 */

interface Reply { code: number; text: string; lines: string[] }

class SmtpConversation {
  readonly #socket: Socket | TLSSocket;
  #buffer = "";
  #lines: string[] = [];
  #waiting: (() => void) | undefined;
  #failure: Error | undefined;

  constructor(socket: Socket | TLSSocket) {
    this.#socket = socket;
    socket.on("data", this.#data);
    socket.on("error", this.#error);
    socket.on("close", this.#close);
  }
  readonly #data = (chunk: Buffer) => {
    this.#buffer += chunk.toString("utf8");
    let at: number;
    while ((at = this.#buffer.indexOf("\r\n")) >= 0) { this.#lines.push(this.#buffer.slice(0, at)); this.#buffer = this.#buffer.slice(at + 2); }
    this.#waiting?.();
  };
  readonly #error = (error: Error) => { this.#failure = new ServerUnreachable(`The SMTP server broke the connection: ${error.message}`); this.#waiting?.(); };
  readonly #close = () => { this.#failure ??= new ServerUnreachable("The SMTP server closed the connection."); this.#waiting?.(); };
  release() { this.#socket.off("data", this.#data); this.#socket.off("error", this.#error); this.#socket.off("close", this.#close); }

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
  async say(command: string | Buffer): Promise<Reply> {
    this.#socket.write(typeof command === "string" ? `${command}\r\n` : command);
    return this.reply();
  }
  quit() { this.#socket.write("QUIT\r\n"); this.#socket.end(); }
  destroy() { this.#socket.destroy(); }
}

const expect = (reply: Reply, ok: (code: number) => boolean, what: string) => {
  if (!ok(reply.code)) throw new Error(`The SMTP server refused ${what}: ${reply.code} ${reply.text}`);
  return reply;
};

/** Connects, says hello, secures the connection where asked, and optionally signs in. */
async function connected(server: ImapServer, credentials?: { user: string; secret: ImapSecret }): Promise<SmtpConversation> {
  let conversation: SmtpConversation | undefined;
  const hello = async () => expect(await conversation!.say(`EHLO ${helloName()}`), (code) => code === 250, "EHLO");
  const socket = await openSocket(server, async (plain) => {
    conversation = new SmtpConversation(plain);
    expect(await conversation.reply(), (code) => code === 220, "the connection");
  }, async () => {
    const offered = await hello();
    if (!offered.lines.some((line) => /^250[- ]STARTTLS/i.test(line))) throw new ServerUnreachable(`${server.host} does not offer STARTTLS.`);
    expect(await conversation!.say("STARTTLS"), (code) => code === 220, "STARTTLS");
    conversation!.release();
  });
  if (server.security === "starttls") conversation = new SmtpConversation(socket);
  const offered = await hello();
  if (!credentials) return conversation!;
  const { user, secret } = credentials;
  const auth = offered.lines.find((line) => /^250[- ]AUTH[ =]/i.test(line))?.toUpperCase() ?? "";
  let answer: Reply;
  if (typeof secret !== "string") {
    const mechanism = oauthMechanism(auth.replace(/^250[- ]AUTH[ =]/, "").split(/\s+/));
    if (!mechanism) { conversation!.destroy(); throw new OAuthUnsupported("The SMTP server offers no OAuth sign-in (AUTH OAUTHBEARER or XOAUTH2)."); }
    answer = await conversation!.say(`AUTH ${mechanism} ${oauthResponse(mechanism, user, secret.token, server)}`);
    // A refused token comes back as a challenge with the error, answered so that the server says 535 (RFC 7628, 3.2.3).
    if (answer.code === 334) answer = await conversation!.say(oauthAbort(mechanism));
  } else if (auth.includes("PLAIN") || !auth.includes("LOGIN")) {
    const password = secret;
    answer = await conversation!.say(`AUTH PLAIN ${Buffer.from(`\u0000${user}\u0000${password}`, "utf8").toString("base64")}`);
  } else {
    expect(await conversation!.say("AUTH LOGIN"), (code) => code === 334, "AUTH LOGIN");
    expect(await conversation!.say(Buffer.from(user, "utf8").toString("base64")), (code) => code === 334, "the user name");
    answer = await conversation!.say(Buffer.from(secret, "utf8").toString("base64"));
  }
  if (answer.code !== 235) {
    conversation!.destroy();
    // What the server said about a refused sign-in is not repeated: it may echo what it was given.
    throw new SignInRefused(typeof secret === "string" ? "The SMTP server refused the user name or the password." : "The SMTP server refused the sign-in.");
  }
  return conversation!;
}

/** Connects, says hello, secures the connection where asked and signs in with a password or an OAuth token. */
async function signedIn(server: ImapServer, user: string, secret: ImapSecret): Promise<SmtpConversation> {
  return connected(server, { user, secret });
}

const helloName = () => "open-workspace.invalid";

/** Signs in and leaves, to check a mailbox's sending side before it is kept. */
export async function smtpCheck(server: ImapServer, user: string, secret: ImapSecret): Promise<void> {
  const conversation = await signedIn(server, user, secret);
  conversation.quit();
}

/** Tests connectivity and optional authentication against an organization outgoing SMTP gateway. */
export async function smtpGatewayCheck(server: ImapServer, credentials?: { user: string; secret: ImapSecret }): Promise<void> {
  const conversation = await connected(server, credentials);
  conversation.quit();
}

/** Submits a message through an organization outgoing SMTP gateway, with optional authentication. */
export async function smtpGatewaySend(
  server: ImapServer,
  credentials: { user: string; secret: ImapSecret } | undefined,
  from: string,
  recipients: string[],
  message: Buffer,
  beforeData?: () => Promise<void>,
): Promise<RecipientOutcome[]> {
  const conversation = await connected(server, credentials);
  try {
    expect(await conversation.say(`MAIL FROM:<${from}>`), (code) => code === 250, "the sender");
    const outcomes: RecipientOutcome[] = [];
    for (const recipient of recipients) {
      const answer = await conversation.say(`RCPT TO:<${recipient}>`);
      outcomes.push({ address: recipient, state: answer.code === 250 || answer.code === 251 ? "accepted" : "refused", reply: `${answer.code} ${answer.text}`, status: answer.code === 250 || answer.code === 251 ? "accepted" : "bounced" });
    }
    if (!outcomes.some((outcome) => outcome.state === "accepted")) { conversation.quit(); return outcomes; }
    expect(await conversation.say("DATA"), (code) => code === 354, "DATA");
    await beforeData?.();
    const taken = await conversation.say(dotted(message));
    if (taken.code !== 250) return outcomes.map((outcome) => ({ ...outcome, state: "refused", reply: `${taken.code} ${taken.text}`, status: "bounced" }));
    conversation.quit();
    return outcomes;
  } catch (error) {
    conversation.destroy();
    throw error;
  }
}

/** Lines starting with a dot get another (RFC 5321, 4.5.2), and the message ends with a lone dot. */
function dotted(message: Buffer): Buffer {
  const text = message.toString("latin1").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  return Buffer.from(`${text}${text.endsWith("\r\n") ? "" : "\r\n"}.\r\n`, "latin1");
}

/** Submits a message: each recipient as the server took it; none taken means nothing was sent. */
export async function smtpSend(server: ImapServer, user: string, secret: ImapSecret, from: string, recipients: string[], message: Buffer, beforeData?: () => Promise<void>): Promise<RecipientOutcome[]> {
  const conversation = await signedIn(server, user, secret);
  try {
    expect(await conversation.say(`MAIL FROM:<${from}>`), (code) => code === 250, "the sender");
    const outcomes: RecipientOutcome[] = [];
    for (const recipient of recipients) {
      const answer = await conversation.say(`RCPT TO:<${recipient}>`);
      outcomes.push({ address: recipient, state: answer.code === 250 || answer.code === 251 ? "accepted" : "refused", reply: `${answer.code} ${answer.text}` });
    }
    if (!outcomes.some((outcome) => outcome.state === "accepted")) { conversation.quit(); return outcomes; }
    expect(await conversation.say("DATA"), (code) => code === 354, "DATA");
    await beforeData?.();
    const taken = await conversation.say(dotted(message));
    if (taken.code !== 250) return outcomes.map((outcome) => ({ ...outcome, state: "refused", reply: `${taken.code} ${taken.text}` }));
    conversation.quit();
    return outcomes;
  } catch (error) {
    conversation.destroy();
    throw error;
  }
}
