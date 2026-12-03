/**
 * Microsoft's addresses, each from the page that names it (DESIGN.md, Sources). Nothing an activity says is sent to
 * unless it is one of these hosts.
 */

/** The Bot Connector service's OpenID metadata: "a static URL that you can hardcode into your application". */
export const botFrameworkMetadata = "https://login.botframework.com/v1/.well-known/openidconfiguration";
/** The issuer of every token the Bot Connector service sends a bot. */
export const botFrameworkIssuer = "https://api.botframework.com";
/** Where the metadata's `jwks_uri` may point. */
export const botFrameworkKeysHost = "login.botframework.com";
/** Microsoft: refresh the cached keys "at least once every 24 hours". */
export const keysKeepFor = 24 * 60 * 60;

/** A single-tenant bot asks its own tenant for the token it presents to the Bot Connector service. */
export const entraLogin = "https://login.microsoftonline.com";
export const graphOrigin = "https://graph.microsoft.com";
export const botFrameworkScope = "https://api.botframework.com/.default";

/** The hosts of Teams' service addresses that this connector sends to: the public cloud and GCC, which share the
 * Bot Framework's sign-in. GCC High and DoD have sign-in and keys of their own and are not served (DESIGN.md). */
export const teamsServiceHosts = ["smba.trafficmanager.net", "smba.infra.gcc.teams.microsoft.com"] as const;
/** The public cloud's global service address, for a conversation named without one (a schedule's conversation). */
export const globalServiceUrl = "https://smba.trafficmanager.net/teams/";

/**
 * A service address Teams put on an activity, as the base the Bot Connector's paths are added to, or nothing when it
 * is not one of Microsoft's: HTTPS on a listed host, with no credentials, port, query or fragment, and a path of plain
 * segments such as `/amer/` or `/teams/`.
 */
export function teamsServiceUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return undefined;
  if (!(teamsServiceHosts as readonly string[]).includes(url.hostname)) return undefined;
  if (!/^(\/[A-Za-z0-9-]+)*\/?$/.test(url.pathname)) return undefined;
  return url.origin + url.pathname.replace(/\/?$/, "/");
}
