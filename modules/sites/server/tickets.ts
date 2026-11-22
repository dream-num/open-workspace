import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * A ticket is what a Site's frame carries in its address on the Site's origin (docs/design/sites.md, section 4): who
 * the visitor is, which Site, and which release or draft version they were let in to see, for a while, signed with a key
 * the server keeps among its sealed secrets. It is not a credential of the workspace: it opens nothing but that
 * Site's files, and only while the visitor still may see them, which is asked again at every request (SAT-11).
 */

export interface Ticket {
  /** The organization. */
  w: string;
  /** The Site. */
  s: string;
  /** The visitor's id and name. */
  u: string;
  n: string;
  /** The release shown, or `null` for a draft version. */
  r: string | null;
  /** The draft version shown: the release's, or the one previewed. */
  v: number;
  /** The workspace's origin the frame sits in, the only one that may frame it and that its bridge answers. */
  a: string;
  /** When it ends, in milliseconds since 1970. */
  e: number;
}

/** How long a frame's address opens a Site: an hour, after which the workspace's page asks for another. */
export const TICKET_LIFETIME = 60 * 60 * 1000;

const encode = (value: Buffer | string) => Buffer.from(value).toString("base64url");

export function tickets(key: Buffer, now: () => number = Date.now) {
  const sign = (body: string) => createHmac("sha256", key).update(body).digest();
  return {
    issue(ticket: Omit<Ticket, "e">, lifetime = TICKET_LIFETIME): { ticket: string; expiresAt: number } {
      const expiresAt = now() + lifetime;
      const body = encode(JSON.stringify({ ...ticket, e: expiresAt }));
      return { ticket: `${body}.${encode(sign(body))}`, expiresAt };
    },
    /** The ticket's content when the server signed it and it has not run out; `undefined` otherwise. */
    read(text: string): Ticket | undefined {
      const [body, signature, extra] = text.split(".");
      if (!body || !signature || extra !== undefined) return undefined;
      const expected = sign(body);
      const given = Buffer.from(signature, "base64url");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
      try {
        const ticket = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Ticket;
        return typeof ticket.e === "number" && ticket.e > now() ? ticket : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
export type Tickets = ReturnType<typeof tickets>;

/** A new key for tickets, kept sealed once and shared by every server of the deployment. */
export const newTicketKey = () => randomBytes(32).toString("base64");
