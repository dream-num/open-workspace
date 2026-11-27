import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { targetFailureReasons, type TargetFailure, type TargetSent } from "@open-workspace/core/chat-platform-targets";

/*
 * What every platform's webhook shares: an address is taken only on the platform's own HTTPS host, on the default
 * port, without a user or password and with the platform's own path. Nothing else is posted to, so an address cannot
 * be bent towards another host, a private network or an open redirect (the guarded transport follows none either).
 * A refusal never repeats the address, which is a secret.
 */

export interface AddressRule {
  /** The hosts the platform posts from, exactly, or a pattern for a platform whose hosts carry a region. */
  hosts: readonly (string | RegExp)[];
  path: RegExp;
  /** Query parameters the address must carry; any other is refused where `query` is "exact". */
  query?: { required: readonly string[]; others: "allowed" | "refused" };
}

export function checkAddress(address: string, rule: AddressRule, platform: string): string | undefined {
  const url = URL.parse(address.trim());
  if (!url) return `This is not an address. Paste the ${platform} webhook's address as ${platform} shows it.`;
  if (url.protocol !== "https:") return `A ${platform} webhook's address starts with https://.`;
  if (url.username || url.password || url.port || url.hash) return `This is not a ${platform} webhook's address.`;
  const host = url.hostname.toLowerCase();
  if (!rule.hosts.some(allowed => typeof allowed === "string" ? allowed === host : allowed.test(host))) return `This address is not on ${platform}'s own host.`;
  if (!rule.path.test(url.pathname)) return `This is not a ${platform} webhook's address.`;
  const names = [...url.searchParams.keys()];
  if (!rule.query) return names.length ? `A ${platform} webhook's address has no query.` : undefined;
  // A key given twice may be read as either value by whoever reads the address: the platform's never repeats one.
  if (new Set(names).size !== names.length) return `This is not a ${platform} webhook's address.`;
  if (!rule.query.required.every(name => url.searchParams.get(name))) return `This ${platform} webhook's address is incomplete.`;
  if (rule.query.others === "refused" && names.some(name => !rule.query!.required.includes(name))) return `This is not a ${platform} webhook's address.`;
  return undefined;
}

/** The UTF-8 bytes a text takes as a JSON string, as a post's body carries it. */
export const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), "utf8") - 2;

/**
 * A text no longer than a platform takes, in characters and, where it counts its message in bytes, in UTF-8 bytes
 * as the post encodes it (`measure`, a JSON string's by default): cut at a whole character, ending with an ellipsis
 * (BRG-053).
 */
export function within(text: string, limit: number, bytes?: number, measure: (text: string) => number = encodedBytes): string {
  const characters = [...text];
  const fits = (count: number) => {
    const cut = count === characters.length ? text : characters.slice(0, count).join("") + "…";
    return bytes === undefined || measure(cut) <= bytes ? cut : undefined;
  };
  if (characters.length <= limit && fits(characters.length) !== undefined) return text;
  // The most characters whose cut fits: found by halving, since a character takes one to four bytes, or six escaped.
  let low = 0, high = Math.min(characters.length, limit) - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle) !== undefined) low = middle; else high = middle - 1;
  }
  return fits(Math.max(0, low)) ?? "…";
}

export const json = { "content-type": "application/json; charset=utf-8" };

export function failed(why: TargetFailure): TargetSent {
  return { sent: false, why, reason: targetFailureReasons[why] };
}

/** What an HTTP status says when the body says nothing more. */
export function byStatus({ status }: PlatformResponse): TargetSent {
  if (status >= 200 && status < 300) return { sent: true };
  if (status === 429) return failed("rate_limited");
  if (status === 401) return failed("credentials_refused");
  if (status === 403) return failed("may_not_post");
  if (status === 404 || status === 410) return failed("removed");
  return failed("unknown");
}

export function parsed(body: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
