# 0044 Protected files open only in approved browsers, bound by DBSC or a page key verified again with WebAuthn, and nothing else reaches them at first

Date: 2026-11-22. Status: accepted, by the owner's plan for the first enterprise release and answers of that day; the names in code are proposed.

## Context

The first enterprise customer keeps finance sheets that its people may read only from browsers the company approved, so that a session cookie stolen from a laptop opens nothing ([requirements-enterprise-release.md](../requirements-enterprise-release.md), section 2.3). The owner's plan proposed a key made by the browser, tied to the person by one WebAuthn check, approved by an administrator, and proofs of that key on every request after RFC 9449; and revoking a lost browser from another one.

What the alternatives protect against:

| Binding | Stops a copied cookie | Stops a copied browser profile | Where |
| --- | --- | --- | --- |
| A WebCrypto key the page cannot export, kept in the browser's storage | Yes | No: the key is in the profile | Every current browser |
| The same, renewed beyond an interval only with WebAuthn | Yes | After the interval: the authenticator is hardware and is not copied | Every current browser with a platform authenticator or a security key |
| Device Bound Session Credentials (DBSC): the browser keeps the key in the TPM or the Secure Enclave and renews short-lived cookies by proving it | Yes | Yes | Chrome on Windows (generally available since Chrome 146); macOS announced |
| TLS client certificates | Yes | Depends on where the key is kept | Needs a PKI the customer runs and a proxy that passes the certificate |
| Device management and attestation | Yes | Yes | Needs the customer's device management |

The owner chose DBSC where the browser has it, and the page's key with WebAuthn again after an interval elsewhere; and that programs, agents, models, the index and the rest are refused protected content in this release.

## Decision

1. **Protection is a policy extension of the authorization service** (AUTH-12): it only adds a condition to a grant that sharing already gives, "from an approved browser of this person, with a fresh proof". Every way in asks the one service, so the web page, direct links, downloads, exports and collaboration are covered by one check, and the explanation of access names the protection.
2. **Approval.** In the browser that asks, the page starts a DBSC registration if the browser offers it, else makes a non-extractable ECDSA P-256 key with WebCrypto. A WebAuthn assertion with user verification signs a challenge that contains the key's thumbprint, which ties the person to the key. An approval record names the person, the key's thumbprint, whether it is hardware-bound, the browser's description and the protected places; it lapses at its lifetime and with the person's membership.
3. **Bound credentials.** Protected content needs a credential that lives at most five minutes and is bound to the key: DBSC's short-lived cookie where DBSC is used; otherwise a proof of possession after RFC 9449, a JWT signed by the key over the method, the address, the time, a once-only id and a nonce the server gave, sent with each request and on the collaboration connection's upgrade. The server keeps once-only ids for their lifetime and refuses a proof seen before, too old or for another address. An open collaboration connection is asked for a new proof at least every five minutes and closed without it.
4. **Verified again.** A software key renews its credential only within the protection's re-verification interval; after it, a WebAuthn assertion is needed. Exporting may require one each time.
5. **Nothing else, in this release.** A request without a browser proof, from a program, an agent, Copilot, a model use, the content index, a site's binding, a mail card, a notification, a cover or a server-drawn preview, is refused protected content with a reason that says so. A later decision may admit apps with tokens bound after RFC 9449.
6. **Nothing kept in the browser.** A protected sheet opens with the collaboration client's offline editing and local cache off, writes nothing to browser storage, and is sent with `Cache-Control: no-store`.
7. **Revoking.** The person revokes a browser from another one after signing in again and a WebAuthn check; administrators revoke within their scope. A revocation ends the approval and every credential bound to the key at once, and closes the key's collaboration connections within five seconds.

## Consequences

- `modules/identity` gets the browser keys, WebAuthn registration and assertions, DBSC registration and refresh endpoints, proofs and nonces; `modules/authorization` gets the protection condition and its explanation; `modules/drive` and Admin get the settings; `modules/office/client` opens protected sheets without offline editing and asks for proofs on the collaboration connection; every module that serves content passes the proof to the authorization check. Package EN2.
- WebAuthn needs a library on the server to verify assertions (SimpleWebAuthn's server package, MIT, is the first candidate); EN2 adds it with its license.
- The workspace must be served over HTTPS for WebAuthn and DBSC; the installation guide says so.
- A person on a browser without DBSC and without a platform authenticator or a security key cannot be approved; Admin shows why.
