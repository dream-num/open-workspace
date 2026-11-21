/*
 * The two things the server does with cookies. Their values here are random tokens in base64url, which need
 * no quoting or escaping.
 */

/** The value of one of a request's cookies, from its `Cookie` header. */
export function readCookie(header: string | undefined, name: string) {
  for (const part of header?.split(";") ?? []) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * A `Set-Cookie` line. The cookie is for the server alone: scripts on the page cannot read it, and the browser
 * sends it along when a person follows a link to the workspace, but not with requests another site makes.
 * `seconds` of 0 takes the cookie away.
 */
export function cookie(name: string, value: string, { seconds, secure }: { seconds: number; secure: boolean }) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(seconds)}${secure ? "; Secure" : ""}`;
}
