# Embed the workspace in a portal or an app

A portal can show a file picker and open an Office editor without sending a person through the workspace home page. The picker lists only the resource IDs the portal requested and the signed-in person can still read. The editor opens one of those resources with read or edit access. Picking a file returns its reference. A separate editor grant authorizes opening it.

## Enable the portal

In the organization's Admin settings, set **Embedded portal origins** to the exact origins of the portals that may embed this workspace. For example, use `https://portal.example`. An origin contains the scheme, host and optional port. Use HTTPS in deployment. For local development a loopback HTTP origin such as `http://127.0.0.1:4100` works. The default list is empty.

Sign the person in to the workspace from the portal using the existing [OAuth integration](accounts.md). Keep their workspace access token on the portal server. Give each user their own authorization. A business record can identify the resources to request, while Drive still checks the person's permission to each resource.

## Issue a grant on the portal server

The following function uses the public TypeScript client. The portal's authenticated request handler supplies the current person's workspace token and the file IDs from that person's business record. Return the grant to the same portal session with `Cache-Control: no-store`.

```ts
import { createWorkspaceClient } from "@universpace/ows-client";

async function pickerGrant(accessToken: string, documentIds: string[]) {
  const workspace = createWorkspaceClient({
    baseUrl: "https://workspace.example",
    headers: { Authorization: "Bearer " + accessToken },
  });
  return workspace.call("workspace.embed.issue", {
    audience: "https://portal.example",
    entry: "picker",
    access: "read",
    resourceIds: documentIds,
    lifetimeSeconds: 120,
  });
}
```

For an editor, issue a new grant with `entry: "editor"`, one resource ID and `access: "read"` or `"edit"`. Editing requires the person's write scope and current permission to edit the file. The grant lasts at most ten minutes. Request a fresh one when it expires. Each grant is issued without an idempotency key because saved command results cannot contain frame credentials.

## Mount the frame in the portal page

The workspace frame sends a ready message. The portal delivers the grant directly to the expected frame at the exact workspace origin. The token stays in page memory. Configure the portal's Content Security Policy to permit its workspace origin in `frame-src`.

```js
function mountWorkspaceFrame(container, workspaceOrigin, grant, handle) {
  const protocol = "open-workspace.embed.v1";
  if (grant.audience !== location.origin) throw new Error("Grant belongs to another portal.");
  const frame = document.createElement("iframe");
  frame.title = grant.entry === "picker" ? "Choose a workspace file" : "Workspace editor";
  const entryUrl = new URL("/embed/" + grant.entry + "/", workspaceOrigin);
  entryUrl.searchParams.set("parent", location.origin);

  function receive(event) {
    if (event.origin !== workspaceOrigin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.protocol !== protocol) return;
    if (message.type === "ready" && message.entry === grant.entry) {
      frame.contentWindow.postMessage({ protocol, type: "open", token: grant.token }, workspaceOrigin);
    } else if (message.type === "picked" || message.type === "saved" || message.type === "cancelled") {
      handle(message);
    }
  }
  window.addEventListener("message", receive);
  frame.src = entryUrl.href;
  container.append(frame);
  return () => {
    window.removeEventListener("message", receive);
    frame.remove();
  };
}
```

Use the workspace's canonical origin as `workspaceOrigin`, for example `https://workspace.example`. Mount the frame directly in the top-level portal page. Give it an appropriate width and height in the portal's layout. A `picked` message carries `resource.workspace`, `resource.type` and `resource.id`. A `saved` message carries the resource reference and its confirmed revision. Remove the listener and frame when the picker closes or the user changes accounts.

## What survives a permission change

Every frame request rechecks the organization's portal policy, the person's membership, any OAuth delegation and Drive authorization. Removing a shared file from the person's permissions removes it from the picker. Withdrawing edit access prevents another save. An organization can remove a portal origin to stop access through its existing grants.

Collaborated documents submit changes to the same Office changeset service as the workspace editor. Installations without collaboration save through Drive using the revision the editor opened. A stale save reports a conflict, and the current revision can be read again. When an acknowledgement is lost, the frame retries the same change ID, base and payload. The server returns the original revision, including when another workspace server handles the retry.

## In a native app's WebView

An iOS or Android app opens a file on the page's mobile editor in a WebView (K5, [decision 0013](../decisions/0013-clients.md)). It needs no portal origin and no setting: the app signs in for its person with OAuth ([accounts](accounts.md)) and asks for a session for one file with its own token.

```http
POST /workspace-api/capabilities/identity.embed.session.create
Authorization: Bearer <the app's access token>

{ "fileId": "report" }
```

The answer is `{ token, expiresAt, entry: "editor", audience: "app:<client id>", access, page }`. `access` is `edit` where the person may edit the file and the app holds `write`, and `read` otherwise; send `"access": "read"` to open it for viewing only. A session lasts at most ten minutes, opens that file and nothing else, lists nothing, is not taken by any other route, and stops working once the person or an administrator takes the app's access away. The capability is served over HTTP and the command line; it is left out of MCP and flows, since its answer is a credential.

Load `page`, `/embed/editor?host=app`, at the workspace's address as the WebView's top page, with the bridge installed before the page loads:

| Platform | The page sends a message with | The app sends a message by evaluating |
| --- | --- | --- |
| iOS, `WKWebView` | `window.webkit.messageHandlers.openWorkspace.postMessage(message)`: add a `WKScriptMessageHandler` named `openWorkspace` | `window.postMessage(message, location.origin)` |
| Android, `WebView` | `window.OpenWorkspace.postMessage(JSON.stringify(message))`: add a JavaScript interface, or a channel, named `OpenWorkspace` | `window.postMessage(message, location.origin)` |

Every message carries `protocol: "open-workspace.embed.v1"`. The page listens only to its own window at its own origin, so nothing the document holds can speak for the app.

| From | Message | Means |
| --- | --- | --- |
| Page | `{ type: "ready", entry: "editor" }` | Send `open` now |
| App | `{ type: "open", token, audience }` | Open the session's file. Sent again with a new session for the same app before `expiresAt`, it renews the credential without reopening the file |
| Page | `{ type: "saved", resource, revision }` | An edit was saved at that revision |
| Page | `{ type: "error", code }` | `unavailable`: the session no longer opens the file (expired, or access taken away); create a new one or close. `conflict`: the file changed under an edit; `save_failed`: a save failed and may be tried again |
| App | `{ type: "close" }` | Save what is pending and answer `closed`; send it when the person leaves by the app's own back gesture |
| Page | `{ type: "closed", resource, revision, saved }` | The person tapped Back, or the app asked: dismiss the WebView. `saved: false` means an edit could not be saved |

Keep the token in memory; never put it in the page's address, a cookie or a log. A portal's frame gets the same `error` and `closed` messages and may send `close` too.

## Tests

The browser acceptance case in `tests/embed.spec.ts` starts a portal on a separate origin, and opens a document in a phone-sized window with an app's bridge and no workspace cookie (K5). The API cases in `apps/api/src/embedding.test.ts` (portals) and `apps/api/src/embedding-app.test.ts` (apps) exercise SQLite and PostgreSQL. The public client can be built and packed locally as described in [its guide](../../packages/client/README.md).
