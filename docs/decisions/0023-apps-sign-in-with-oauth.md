# 0023 Apps and programs sign in with OAuth 2.1 only, register themselves, and organizations can restrict them

Date: 2026-11-21. Status: accepted; [decision 0056](0056-service-accounts-and-consent.md) adds service accounts with a credential of their own, and what the consent page names.

## Context

K1 makes the workspace an authorization server for its own apps, outside MCP clients and the command line (MCP-03, AG-02 to AG-04, EXT-05). The design left open whether people may also make personal access tokens, and the MCP clients people use (Claude Desktop, Cursor and the like) expect to register themselves. The owner of the project decided both on 2026-11-21: OAuth only, without personal access tokens; any app may register, and administrators may restrict which ones their organization's people use.

The other choices were opaque tokens or signed ones (JWT), and what an administrator's grant to an app carries.

## Decision

1. **OAuth 2.1 only.** Apps use the authorization code with PKCE (S256) through the person's browser (RFC 8252); a program without a browser uses the device authorization grant (RFC 8628), which is also how scripts sign in. There are no personal access tokens, as Google Workspace has none: every grant has an app, is visible to its person and to administrators, and can be taken back.
2. **Self-registration for public clients.** Any app registers itself (RFC 7591), with redirect addresses limited to HTTPS, loopback HTTP and schemes of its own. No client secrets.
3. **The organization decides.** An organization's administrators trust or block an app; the setting `identity.appAccess` lets people use any app but the blocked ones (the default) or only the trusted ones. The answer is read on every call, so blocking takes effect at once.
4. **Opaque tokens, kept as hashes, checked on every call.** An access token lasts an hour and a refresh token 30 days; a refresh token is replaced when used, and one used twice ends the grant. Every call reads the grant, the person's membership and the organization's word, so taking access back needs no expiry to pass (AT-13). Signed tokens would have saved a database read per call and could not be taken back before they expire.
5. **One grant per person, app and organization**, made in the organization the person works in when they answer. Asking again widens it.
6. **Administration is a scope of its own.** A grant names `read`, `write` and `administer`. Without `administer` an organization administrator's app acts as a member, and a deployment administrator's has no deployment rights; only an administrator can grant it (ADM-06, AT-50).

## Consequences

- `modules/identity` gains `apps.ts`, `apps-repository.ts`, the capabilities `identity.app.list`, `identity.app.revoke`, `identity.client.list`, `identity.client.policy`, and a client package for Admin › Security › App access control. The database gains migration 11 with the tables of clients, policies, grants, codes and tokens, in both databases.
- `Principal` and `ExecutionContext` carry the app as `via` and `delegation`; the audit and tasks can name it (AG-03).
- The MCP endpoint answers an unauthenticated request with `WWW-Authenticate` naming the resource metadata (RFC 9728).
- An app is never shown, or given a hand in, the grants of the person it acts for.
