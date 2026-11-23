# 0056 Programs reach the workspace as a person or as a service account of one organization, never across organizations

Date: 2026-11-23. Status: accepted. Adds to [decision 0023](0023-apps-sign-in-with-oauth.md), whose points stay as they are for apps that act for a person.

## Context

The workspace offers one MCP endpoint and one API. Every call so far is a person's: an app holds a grant made by one person, for one app, in one organization, with the scopes read, write and administer (decision 0023), and administration reaches MCP only where an organization opened it ([decision 0024](0024-services-per-organization.md)).

After connections to outside services were settled as personal or the organization's ([decision 0055](0055-connections-to-outside-services.md)), the owner asked on 2026-11-23 whether what the workspace offers over MCP should likewise come as personal, organizational and global, and noted that authorizing may need to tell accounts apart. Two gaps showed. A program that works for an organization and for no person, a company's back office, a build, a team's shared agent, had no way in: service principals existed only for the organization's own flows. And a grant was made "in the organization the person works in when they answer", without the consent page saying which account and which organization, which a person with several can get wrong. The owner agreed to the two additions below.

## Decision

1. **One endpoint, two kinds of caller.** There is no second MCP server and no second API. What differs is who calls: a person through an app, or a service account of an organization. The tools listed and every call follow from that caller, as before.
2. **Consent names the account and the organization.** The page where a person approves an app shows the account signed in and the organization the grant is for, lets the person change either before approving, and the app's connection carries the organization's name so that the client can show it. A grant stays one per person, app and organization: a person in two organizations approves twice, and neither grant reaches the other organization.
3. **A service account is an organization's own caller.** An organization's administrators create it, with a name, what it is for and who answers for it. It is a principal of the kind `service`, belongs to that organization, is nobody's member seat, cannot sign in to the page, and has only the access it is given: grants on resources as a person would get them, and the scopes read and write. It holds `administer` only when an administrator gives it and the organization has opened administration to programs.
4. **Its credential is made for programs.** A service account signs in with the OAuth client credentials grant, by a secret shown once and kept as a hash, or by a key whose public half is registered. Access tokens stay opaque and last an hour. A credential is rotated with the old one valid for a set time beside the new, and revoked at once. This is the one place a client has a secret: decision 0023's "no client secrets" stays for apps that register themselves.
5. **The same rules on every way in.** A service account calls the API, MCP and the command line alike, is checked on every call, can subscribe to the events it may read, and is named in the audit, in version histories and in activity wherever a person would be.
6. **Nothing spans organizations.** No token, a person's or a service account's, reaches a second organization's data. What a deployment's administrators do across organizations is administration: the `administer` scope of a deployment administrator, opened explicitly, as it already is.
7. **One kind of service principal.** The principal an organization's flow runs as ([design/automation.md](../design/automation.md)) and the organization's own agent of WA5 are service accounts in this sense, so administrators see and bound them in one place.

## Alternatives

- Three endpoints or servers, personal, organizational and global. Not chosen: the catalog and the checks are one, and the caller already decides what is listed and allowed.
- A scope that reads across organizations for operators. Not chosen: it would undo the separation of organizations for a convenience, and operators' work is administration, not reading tenants' data.
- Personal access tokens for programs. Not chosen, as in decision 0023: a token made by a person carries that person's rights, lapses when they leave, and hides which program used it.
- Having a program borrow an administrator's grant. Not chosen for the same reasons.

## Consequences

- The requirements for programs and agents become version 1.6 with AGF-030 to AGF-032 and AGT-24 to AGT-26.
- `modules/identity` gains service accounts and the client credentials grant; Admin › Security › App access control shows people's grants and service accounts apart. Package K6 builds it.
- A service account is not a seat: it is not counted as a member, and it is listed with what it can reach and when it last called.
