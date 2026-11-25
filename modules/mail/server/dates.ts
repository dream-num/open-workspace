import type { MailSentDate } from "@open-workspace/mail-contracts";

/*
 * A message's own date (G7, GLB-049). The Date header says when its author's program sent it, on the author's clock:
 * `Thu, 3 Dec 2026 09:00:00 +0800`. The instant and the offset it was written with are kept apart, so that a reader's
 * page shows the instant in their own zone and can still say what the sender's clock read. When it arrived is the
 * provider's own record and stays `receivedAt`; neither is ever put in place of the other, and the source is never
 * rewritten.
 */

const ZONES: Record<string, string> = { UT: "+00:00", GMT: "+00:00", Z: "+00:00" };

/** The sent date of a Date header as it was written, or nothing when the header is missing or cannot be read. */
export function sentDateOf(header: string | undefined | null): MailSentDate | undefined {
  if (!header) return undefined;
  // A comment such as `(CST)` after the offset says nothing the offset does not.
  const written = header.replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
  const at = Date.parse(written);
  if (Number.isNaN(at)) return undefined;
  const zone = written.split(" ").at(-1) ?? "";
  const numeric = /^([+-])(\d{2})(\d{2})$/.exec(zone);
  // RFC 5322's -0000 says the offset is not known; an obsolete zone name other than UT or GMT is not trusted.
  const offset = numeric ? (zone === "-0000" ? undefined : `${numeric[1]}${numeric[2]}:${numeric[3]}`) : ZONES[zone];
  return { at, ...(offset ? { offset } : {}) };
}

/** A JMAP `Date` (RFC 8621): RFC 3339 with the offset the header had, such as `2026-12-03T09:00:00+08:00`. */
export function sentDateOfJmap(value: string | undefined | null): MailSentDate | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  const offset = /([+-]\d{2}:\d{2}|Z)$/.exec(value)?.[1];
  return { at, ...(offset ? { offset: offset === "Z" ? "+00:00" : offset } : {}) };
}

/** The languages a Content-Language header declares, as written (RFC 3282); nothing is guessed from the text. */
export function languagesOf(header: string | undefined | null): string[] | undefined {
  const tags = (header ?? "").split(",").map((tag) => tag.replace(/\([^)]*\)/g, "").trim()).filter((tag) => /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(tag));
  return tags.length ? tags : undefined;
}
