# 0073 Business Plus scope for phase 1: internal services first, external connectors verified by the owner, no SAML IdP, retention port before policy deletion

Date: 2026-12-05. Status: accepted, by the owner's review of all 256 unfinished rows of [the Business Plus feature matrix](../parity/business-plus.md) on 2026-12-05. Extends [decision 0105](0105-native-rust-mail-engine.md) (native Apache-2.0 Rust mail engine `open-workspace-mail`), [decision 0015](0015-calls-meetings-and-minutes.md) (calls and the media service), [decision 0028](0028-every-app-for-programs-and-agents.md) (every app for programs and agents) and [decision 0055](0055-connections-to-outside-services.md) (connections to outside services).

## Context

On 2026-12-05 the Business Plus parity matrix held 329 rows: 73 done, 67 partial and 189 missing. To bring phase 1 to a clean completion — where a company of up to 300 people can install Open Workspace on one machine and use it every day — the owner reviewed every remaining row and sorted the 256 unfinished rows into three buckets:

- **Now (111 rows):** build in phase 1 (packages BP21 to BP39, plus BP40 to BP51 for external mail, release readiness, Contacts across the workspace and Departments).
- **Later (88 rows):** defer to phase 2 (Exchange/Outlook interop, Android Enterprise and endpoint management, Forms, Vault discovery pages, eSignature, LDAP, 500 interactive participants, telephone dial-in, enterprise CDN, native desktop/mobile apps and Drive security insights).
- **Not doing (57 rows):** explicitly `out of scope` for Open Workspace.

Several architectural boundaries also had to be settled so builders do not diverge.

## Decision

1. **Internal first, external too.**
   - **Internal services count as workspace features built now:** Mail on the workspace's own optional native Rust mail engine `open-workspace-mail` (resuming E1, E2, E4 and E5 in BP22) and Meet media on the workspace's own optional media service (resuming R3 and R4 in BP27).
   - **External connections are built after the internal path:** Gmail and Microsoft 365 connected accounts (BP40 / E3), webmail imports (BP23), CRM and GitHub connectors (BP29), mail deliverability on a real domain (BP42), TURN behind restricted networks (BP43) and CardDAV with real clients (BP50). Builders verify them against fakes and contract tests; only the owner accepts them against real external accounts and networks. Until the owner accepts one, its parity row stays `partial` with "awaiting the owner's acceptance".
2. **Programs can do everything people can.** Every action in every Business Plus package — including meeting media (audio, transcript, recording) — is a declared capability over HTTP, MCP, the command line and flows, and every state change is a declared event ([decision 0028](0028-every-app-for-programs-and-agents.md)).
3. **CRM and GitHub are workspace connectors, not app-specific features.** One connector point in Copilot (`BP29`) serves any CRM and GitHub (or an uploaded code folder) so the assistant uses that context across Mail, Chat, Calendar and Docs alike. No Salesforce-only path is built.
4. **Open Workspace is not a SAML identity provider.**
   - Do not build a SAML 2.0 IdP or a catalog of 200 ready-made SAML integrations.
   - Keep SAML 2.0 as a Service Provider and the OIDC provider presets built in BP18 F.
   - Bring employees into Open Workspace via inbound SCIM 2.0 (Okta, Microsoft Entra ID, Google) and bulk CSV import (`BP31`). Outbound provisioning to external apps is deferred to phase 2.
5. **Retention comes before deletion by policy.** A platform retention port in `platform/server-core` (`BP21`) holds retention rules per app and per organization plus legal holds, checked by every module before policy-driven deletion, with an event and audit record for each policy deletion. Chat's automatic message expiry (`BP33`) is its first consumer. Vault's discovery UI, search and matter exports remain deferred to phase 2.
6. **Android Enterprise and endpoint management are deferred together to phase 2.** ChromeOS and Chrome browser management rows are `out of scope`.
7. **Explicitly out of scope (57 rows):**
   - Google-only services and reports: Chrome browser actions and sync, additional Google services controls, Data Studio, Voice, Education data transfer, hosting emissions report, browser-integrated assistant, Colab notebooks, ChromeOS/Chrome device policies and inventory.
   - Vendor-specific Gemini model tiers, rate allowances and promotional access (Fast, Pro, Thinking, million-token context, promotional presentations, workflows and translated speech). Functional AI parity is measured by the result a user obtains with an organization-selected model.
   - Music and soundtrack generation.
   - Google's hosted SLA (99.9%) and standard customer support commitments.
   - Keep notes, Vids video authoring and synthetic video/avatar generation, and AppSheet no-code app builder.
   - The premium image model redo tier, monthly spreadsheet model-call allowances, and extracting structured fields from smart chips.
   - The catalog of over 200 ready-made SAML integrations.

## Alternatives

- **SAML 2.0 identity provider:** Three options were weighed — building a SAML 2.0 IdP inside Open Workspace, bundling an external identity broker such as Keycloak, or building neither. Building an IdP inside Open Workspace adds long-term cryptographic, XML-signature and connector-catalog maintenance when small and mid-sized companies (up to 300 seats) either already run Okta/Entra/Google or use Open Workspace's own passkeys and passwords. Bundling Keycloak violates the single-machine simplicity goal and adds a heavy dependency. The owner chose **neither**: Open Workspace acts as a SAML/OIDC Service Provider and accepts inbound SCIM 2.0 provisioning.
- **Salesforce-only Mail integration vs workspace CRM connector:** A hardcoded Salesforce plugin inside Mail would duplicate authentication, consent and context retrieval for every other CRM and app. A general workspace connector port lets Copilot enrich Mail, Chat, Calendar and Docs from any CRM behind one contract.
- **Building full Vault now vs a retention port first:** Full legal discovery (matter search, holds UI and multi-app evidence exports) is a large standalone surface not required for daily 300-seat operation, whereas policy-driven deletion (such as Chat message expiry) cannot safely ship without a central hold/retention check. Adding the platform retention port first prevents modules from deleting data that future legal holds must protect.
- **Including Keep, Vids and AppSheet in phase 1:** Each is a separate product category with significant surface area; excluding them keeps phase 1 focused on the core workspace (Drive, Office, Mail, Calendar, Chat, Meet, Contacts, Sites, Flows, Copilot, Admin) and single-machine release readiness.

## Consequences

- [docs/parity/business-plus.md](../parity/business-plus.md) marks the 57 excluded rows `out of scope` referencing this record, marks the 88 deferred rows `Deferred by the owner, 2026-12-05.`, and assigns the 111 active rows plus new Contacts (`BP50`) and Departments (`BP51`) rows to packages BP21 to BP51.
- [docs/guides/accounts.md](../guides/accounts.md) records that SAML 2.0 Service Provider sign-in is built (BP18 F) while SAML IdP is out of scope.
- [docs/roadmap.md](../roadmap.md) tracks BP20 to BP51 across five waves, including single-machine release readiness (`BP41` to `BP49`) and an early local-network trial after waves 1 and 2.
- External integrations (`BP23`, `BP29`, `BP40`, `BP42`, `BP43`, `BP50`) are tracked on a `needs-owner` acceptance issue and never marked `done` until the owner signs off against real external systems.
