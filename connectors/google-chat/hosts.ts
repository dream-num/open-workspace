/**
 * Google's addresses and names, each from the page that gives it (DESIGN.md, Sources). Nothing is sent anywhere else.
 */

/** "Bearer Tokens received by apps will always specify this issuer" (Verify requests from Google Chat). */
export const chatIssuer = "chat@system.gserviceaccount.com";
/** Where the issuer's certificates are published, for an app whose authentication audience is its project number. */
export const chatCertificates = "https://www.googleapis.com/service_accounts/v1/metadata/x509/" + chatIssuer;
/**
 * How long certificates read are kept. Google's answer names its own lifetime in `Cache-Control`, which the interface
 * does not carry, so they are kept an hour; a token under a key id that is not among them reads them again sooner.
 */
export const keysKeepFor = 60 * 60;
/** google-auth-library's `CLOCK_SKEW_SECS_`, which the samples of the verification page call. */
export const clockSkew = 300_000;
/** google-auth-library's `DEFAULT_MAX_TOKEN_LIFETIME_SECS_`: a token that expires further ahead is refused. */
export const maxTokenLife = 86_400_000;

/** A service account's token comes from Google's OAuth 2.0 server, by the JWT bearer grant (Using OAuth 2.0 for Server to Server Applications). */
export const tokenOrigin = "https://oauth2.googleapis.com";
export const tokenUrl = tokenOrigin + "/token";
/** The scope for calling the Chat API as the Chat app ("Authenticate as a Google Chat app"). */
export const chatBotScope = "https://www.googleapis.com/auth/chat.bot";
export const privateSpaceScopes = ["chat.app.messages.readonly", "chat.app.spaces"].map(scope => "https://www.googleapis.com/auth/" + scope);
/** Google's own limit on an assertion: at most an hour after it was issued. */
export const assertionLife = 3600;

/** The Chat API, the only origin a request that carries the app's bearer goes to. */
export const chatApi = "https://chat.googleapis.com";
