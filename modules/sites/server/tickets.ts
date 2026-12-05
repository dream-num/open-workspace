import { sealer } from "@open-workspace/server-core/config/secrets";

/*
 * A ticket is what a Site's frame carries in its address on the Site's origin (docs/design/sites.md, section 4): who
 * the visitor is, which Site, and which release or draft version they were let in to see, for a while, encrypted with a key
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
  /** The visitor's language within the Site's, and how it was arrived at (G8): absent for a Site that declares none. */
  l?: string;
  ls?: "chosen" | "settings" | "browser" | "default";
  /** True when the ticket serves an anonymous public Site without a workspace session (BP38). */
  p?: true;
}

/** How long a frame's address opens a Site: an hour, after which the workspace's page asks for another. */
export const TICKET_LIFETIME = 60 * 60 * 1000;

export function tickets(key: Buffer | (() => Buffer), now: () => number = Date.now) {
  const cipher = sealer(key);
  return {
    issue(ticket: Omit<Ticket, "e">, lifetime = TICKET_LIFETIME) {
      const expiresAt = now() + lifetime;
      const sealed = cipher.seal(JSON.stringify({ ...ticket, e: expiresAt }));
      return { ticket: Buffer.from(sealed, "base64").toString("base64url"), expiresAt };
    },
    read(text: string): Ticket | undefined {
      if (!/^[A-Za-z0-9_-]{40,4096}$/.test(text)) return undefined;
      try {
        const ticket = JSON.parse(cipher.open(text)) as Ticket;
        return ticket.e > now() ? ticket : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
export type Tickets = ReturnType<typeof tickets>;
