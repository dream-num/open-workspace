# Working with external automation tools

Open Workspace works alongside external workflow and automation platforms—including **n8n**, **Microsoft Power Automate**, **Zapier**, **Make**, and custom scripts—using standard HTTP, MCP, OAuth 2.1, and signed webhooks.

Consistent with [decision 0034](../decisions/0034-flows.md) and [decision 0080](../decisions/0080-outside-services-through-connectors.md), Open Workspace ships **no third-party automation runtimes, custom n8n nodes, or proprietary connector packages**. Every workspace action is a documented capability served over HTTP and MCP, and every state change is a CloudEvents event delivered over Standard Webhooks.

## How the two directions work

| Direction | Mechanism | Authentication & trust |
| --- | --- | --- |
| **External tool → Open Workspace** (trigger actions, read/write files, search, mail, chat, tables) | HTTP API (`/workspace-api/v1/capabilities/<id>`) or MCP endpoint (`/mcp`) | OAuth 2.1 app grant (PKCE or device code, [decision 0023](../decisions/0023-apps-sign-in-with-oauth.md)) or organization service account |
| **Open Workspace → External tool** (react to workspace events in real time) | Outside subscriptions (`workspace.subscription.create`, [decision 0038](../decisions/0038-outside-subscriptions.md)) | Standard Webhooks HMAC-SHA256 signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`) over CloudEvents JSON |
| **Open Workspace Flows → External tool** (invoke a workflow step from Flows) | Outside HTTP connections (X6) or incoming webhook flow starters (BP52) | Sealed API key, OAuth client credentials, or Standard Webhooks signing secret |

## 1. Granting access to an external automation tool

1. **Discover OAuth & API endpoints** from your deployment origin (`https://workspace.example.com`):
   - OpenID / OAuth metadata: `GET /.well-known/oauth-authorization-server`
   - MCP protected resource metadata: `GET /.well-known/oauth-protected-resource`
   - Capability catalog & OpenAPI schemas: `GET /workspace-api/v1/openapi.json`
2. **Register or authorize the app** via OAuth 2.1:
   - Public clients can register dynamically via OAuth 2.1 dynamic client registration or use a client registered by an administrator.
   - An administrator governs which apps may connect—and can restrict an app to specific **users/groups/departments**, specific **toolsets** (for example `drive` only), **read-only mode**, and **blocked sensitivity labels**—in **Admin › Security › Connected apps** (see [docs/guides/mcp.md](mcp.md)).
   - Users sign in and grant scoped access; every call made through the grant is audited with `actedBy: "agent"` (`delegated_app`) and visible in **Settings › Connected outside agents**, where the user can revoke it in one click.
3. **Call any workspace capability** over HTTP or MCP:
   - **HTTP:** `POST /workspace-api/v1/capabilities/<capability.id>` with `Authorization: Bearer <access_token>` and `Content-Type: application/json`.
   - **MCP:** Connect an MCP-compatible workflow node (such as n8n's MCP Client Tool) to `https://workspace.example.com/mcp` with the OAuth bearer token.

## 2. Subscribing to Open Workspace events (webhooks)

External tools receive workspace events without polling by creating an **outside subscription**:

```bash
curl -X POST https://workspace.example.com/workspace-api/v1/capabilities/workspace.subscription.create \
  -H "Authorization: Bearer <access_token>" \
  -H "Content-Type: application/json" \
  -d '{
    "address": "https://n8n.example.com/webhook/open-workspace-events",
    "types": ["drive.file.*", "automation.flow.*"],
    "description": "Sync new Drive files into n8n"
  }'
```

The response returns a **signing secret** (`whsec_...`) **once**. Save it in your automation tool's credentials.

### Verifying incoming webhook signatures

Every delivery is a `POST` request with a CloudEvents 1.0 JSON body (`application/cloudevents+json`) and Standard Webhooks headers:

- `webhook-id`: unique event ID (use for idempotency / deduplication)
- `webhook-timestamp`: Unix timestamp in seconds (reject if more than 5 minutes off)
- `webhook-signature`: space-separated `v1,<base64-hmac-sha256>` over `${webhookId}.${webhookTimestamp}.${rawBody}` using the base64-decoded secret (after stripping `whsec_`)

Deliveries triggered by an agent or delegated app also include explicit attribution headers (`X-Open-Workspace-Acted-By: agent`, `X-Open-Workspace-Agent-Kind`, and opaque `X-Open-Workspace-On-Behalf-Of`) so downstream receivers distinguish automated activity from direct human actions.

> **Network rules:** Webhook targets must use `https://` on the public internet unless your deployment explicitly enables `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES=true` for private RFC 1918 networks. Loopback and cloud metadata addresses are always blocked.

## 3. Recipes for popular platforms

### n8n

- **Trigger an n8n workflow from Open Workspace:**
  1. Add a **Webhook** trigger node in n8n (`POST`, Raw Body enabled) and copy its production HTTPS URL.
  2. Create an outside subscription in Open Workspace pointing to that URL for your chosen event types (for example `drive.file.created` or `approvals.request.decided`).
  3. Add a **Code** or **Crypto** node directly after the Webhook node to verify `webhook-signature` against your `whsec_...` secret (HMAC-SHA256 of `${webhook-id}.${webhook-timestamp}.${rawBody}`) and reject stale timestamps (`> 300s`).
- **Call Open Workspace from n8n:**
  - Use the built-in **HTTP Request** node with **OAuth2 API** credentials pointing to Open Workspace's authorization and token endpoints, calling `POST /workspace-api/v1/capabilities/<id>` (for example `drive.file.list`, `office.sheet.append`, `chat.message.send`).
  - Or connect n8n's **AI Agent + MCP Client Tool** to `https://workspace.example.com/mcp` using the same OAuth2 bearer token.
- **Trigger an Open Workspace Flow from n8n:**
  - Create an incoming-webhook flow starter (`automation.webhook.create`) in Open Workspace Flows and send signed `POST` requests from n8n to `/workspace-api/automation/incoming/<token>`.

### Microsoft Power Automate

- **Call Open Workspace from Power Automate:**
  1. Download `https://workspace.example.com/workspace-api/v1/openapi.json` and import it as a **Custom Connector** in Power Automate, configuring **OAuth 2.0** security with your registered client credentials.
  2. Use any imported capability action (such as `drive.file.list` or `approvals.request.create`) directly in your Power Automate flow.
- **Trigger Power Automate from Open Workspace:**
  1. Start a flow with the **When an HTTP request is received** trigger (HTTPS endpoint).
  2. Register that HTTPS URL with `workspace.subscription.create`.
  3. Validate `webhook-timestamp` and `webhook-signature` (or use a shared secret verification step / Azure Function) before processing the CloudEvents payload.

### Zapier

- **Trigger a Zap from Open Workspace:**
  1. Create a Zap with **Webhooks by Zapier › Catch Raw Hook** so you receive the exact raw request body for signature verification.
  2. Subscribe that hook URL via `workspace.subscription.create`.
  3. Add a **Code by Zapier** step to verify the Standard Webhooks HMAC-SHA256 signature and parse the CloudEvents JSON (`data`, `type`, `subject`).
- **Call Open Workspace from a Zap:**
  - Use **Webhooks by Zapier › Custom Request** (`POST`) or a private Zapier OAuth2 integration calling `/workspace-api/v1/capabilities/<id>` with your OAuth bearer token.

## 4. Security and governance checklist

- **Principle of least privilege:** Prefer read-only policies (`readOnly: true`) and narrow toolsets (`allowedToolsets`) in **Admin › Security › Connected apps** for reporting or sync integrations.
- **Sensitivity label protection:** Configure `blockedSensitivityLabels` on outside client policies so files marked `Confidential` or `Restricted` are never readable by external automation tools.
- **Residency & network boundaries:** All outbound calls from Open Workspace Flows to external automation endpoints pass through `modules/region` (G9) residency checks and SSRF protection.
- **Audit visibility:** Filter **Admin › Reporting › Audit and investigation** by **Acted by › Agent on behalf of person** to review every external tool call separately from direct human actions.
