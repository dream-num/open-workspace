# 0080 Outside services, search, and reading go strictly through administrator-connected connectors

Date: 2026-12-07. Status: accepted, by the owner's supplementary requirements of 2026-12-07 (Requirement V, BP66). Reaffirms and completes [decision 0055](0055-connections-to-outside-services.md) and supersedes the separate `copilot_connectors` store introduced during BP29 under [decision 0073](0073-business-plus-scope.md).

## Context

[Decision 0055](0055-connections-to-outside-services.md) established that Open Workspace has **one kind of connection to outside services** (X6 HTTP connections and X8 MCP connectors), governed by administrators for flows, Copilot, and the Workspace Agent alike.

During BP29, a parallel store (`copilot_connectors`, `copilot.connector.*`, `WORKSPACE_CONNECTOR_PORT`) was introduced for CRM and code repositories. Maintaining two separate connector stores splits credentials, audience policies, residency checks, usage accounting, and audit trails across modules.

Meanwhile, workspace assistants and research workflows increasingly need live web search, page extraction, and recurring external source monitoring. Shipping a built-in headless browser service, crawler, sandboxed code execution VM, or self-hosted meta-search engine inside Open Workspace would place scraping compliance (Terms of Service, `robots.txt`, copyright, rate-limiting) and high-risk sandbox maintenance directly onto every self-hosting organization.

## Decision

1. **Web search, reading, and collection go only through third-party services connected via X6/X8.**
   - Administrators connect external search, extraction, CRM, code, and domain services over MCP (X8) or signed/authenticated HTTP connections (X6).
   - The third-party service providers carry the legal and operational compliance burden (Terms of Service, `robots.txt`, copyright, crawling politeness, and rate limits).
2. **The workspace builds and ships none of the following:**
   - No browser automation service for agents.
   - No web crawler or scraper.
   - No VM or code execution sandbox for agents.
   - No built-in meta-search engine (such as SearXNG) and no scraped-SERP reseller presets.
3. **The workspace secretary is not a general open agent.**
   - Built-in assistants (Copilot, Gems, Research, Daily Briefings, Mail AI, and the Workspace Agent) operate strictly within workspace capabilities and administrator-approved X6/X8 connections.
   - People who want a general-purpose open agent connect an outside agent over MCP or the CLI (`apps/cli`) under their own OAuth 2.1 grant, subject to administrator client policies, toolset/read-only limits, and sensitivity-label restrictions (decisions [0023](0023-apps-sign-in-with-oauth.md), [0035](0035-ways-in-for-agents.md), and Requirement V.8).
4. **One connection system across every module (V.1–V.2).**
   - CRM and code connectors are consolidated into X6/X8 (`automation_connectors` and `automation_connections`), exposed to other modules through a single server-core port (`OUTSIDE_CONNECTIONS_PORT`).
   - The parallel `copilot_connectors` table, `copilot.connector.*` capabilities, and `WORKSPACE_CONNECTOR_PORT` are removed after a lossless data-preserving migration that moves existing configurations and keeps their sealed credentials under [decision 0012](0012-settings-and-secrets.md).
5. **Verified, removable presets with residency awareness (V.3).**
   - Admin offers a small data-driven preset catalog of direct, first-party search and extraction APIs (Tavily, Exa, Brave Search API, Parallel, Bocha, and Alibaba Cloud IQS), each declaring its `dataRegions` and integrating with `modules/region` (G9) residency checks.
6. **Strict outbound DLP, outside-content containment, and monthly governance (V.4–V.6).**
   - Even a "read" call leaves the workspace: content carrying any sensitivity label (BP30) never enters outbound arguments; typed sensitive values enter only when explicitly typed by the caller; per-connection `outboundWorkspaceContent` (`none` by default for search presets, `titles`, or `excerpts`) is enforced server-side; sent arguments appear in citations and the audit log.
   - All results returning from outside connections carry external provenance (`outsideOrg: true`, `triggerKind: "content"`), are scanned for prompt injection, and obey Part N.5 containment (cannot trigger writes, raise `P0` alerts, or confirm from cards).
   - Monthly call usage is tracked per `(connection, department, month)` under S.1 `organization.privacy.minimumGroupSize`, with optional per-connection monthly caps.
7. **External automation tools integrate over standard protocols (V.9).**
   - Tools such as n8n, Microsoft Power Automate, and Zapier integrate via OAuth 2.1 over HTTP/MCP and receive events via signed Standard Webhooks outside subscriptions (X1, [decision 0038](0038-outside-subscriptions.md)). Consistent with [decision 0034](0034-flows.md), zero n8n code, custom nodes, or packages are shipped.

## Alternatives

- **Keep `copilot_connectors` beside X6/X8 connectors:** Rejected because it fragments credential governance, DLP enforcement, residency checks, and auditing across two independent connector stacks, directly violating point 1 of [decision 0055](0055-connections-to-outside-services.md).
- **Bundle a built-in crawler, headless browser, or SearXNG service:** Rejected because it shifts scraping/ToS/copyright liability onto self-hosting deployments and adds heavy operational infrastructure prohibited by [decision 0016](0016-heavy-work-optional-and-queued.md).
- **Turn the Workspace Agent into an open shell/browser agent:** Rejected because uncontrolled local code execution and web browsing violate the workspace's bounded capability security model; users who need an open agent connect one externally through OAuth-gated MCP or CLI.

## Consequences

- `copilot_connectors` rows are losslessly migrated into `automation_connectors` / `automation_connections` in migration 680; `copilot.connector.*` and `WORKSPACE_CONNECTOR_PORT` are removed.
- All assistants (Copilot, Gems, Research, Daily Briefings, Mail AI, and Flows) share X6/X8 connections via `OUTSIDE_CONNECTIONS_PORT`, emitting source citations that include the connection name, operation name, and actual arguments sent.
- Outbound DLP, Part N.5 prompt-injection containment, MCP tool-description diff & poisoning checks, outbound agent attribution headers (`X-Open-Workspace-Acted-By`), monthly usage caps, and inbound outside-agent restrictions form one cohesive trust boundary.
- External automation integration is documented in [docs/guides/external-automation.md](../guides/external-automation.md) and inbound outside-agent governance in [docs/guides/mcp.md](../guides/mcp.md).
