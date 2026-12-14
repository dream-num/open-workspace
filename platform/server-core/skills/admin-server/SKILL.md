---
name: admin-server
description: Running the workspace's server - its deployment file, which modules it loads, the page it serves, the worker beside the API, TLS at the gateway, the log and its level, metrics for Prometheus, the mobile apps that open its links, the optional cover service, and the origins that may embed an organization's picker and editor. For an administrator of the deployment's agent; read it before changing a workspace setting of the server.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The server

Open Workspace {{version}}. Use this when the deployment's administrator sets up a server, splits the worker from the API, wants logs for a collector or metrics for Prometheus, makes the mobile apps open the workspace's links, or when an organization embeds the workspace's picker and editor in its own portal. Almost everything here is the deployment's: a `WORKSPACE_` variable of the server, or a key of its deployment file, read at the next start, shown in Admin › Account › Server and by `capability:admin.setting.list` with scope `deployment` to the deployment's administrators only. The database and the store of files are the skill `admin-storage`; several machines, `admin-cluster`; the organization's brand, `admin-brand`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `deployment`: every `workspace.` setting with the value the environment and the deployment file set, a secret only as set or not. An organization's administrator who is not the deployment's is refused there, and sees only `setting:workspace.embedOrigins` and the other settings of the organization with scope `organization`.
- `capability:workspace.status.get`: which parts of the server run and what each can do now.
- `capability:admin.monitoring.health.get`: single-machine operational health, database and storage readiness, disk usage, queue backlog, outbox lag, active WebSocket/collaboration sessions, TLS certificate expiry, and Node.js memory/event-loop lag (deployment administrators only).

## Steps

Each change is the administrator's on the server's machine, followed by a restart, one machine at a time. You propose the value and why.

1. **Where settings come from**: `setting:workspace.configFile` names a JSON file of settings by key, read before the environment, which overrides it. Keep secrets out of it; they go into the deployment's own secrets.
2. **What the server loads**: `setting:workspace.modules` (`WORKSPACE_MODULES`), the modules by id; without it all of them. Leaving a module out takes its app from every organization: ask first. An organization turning a service off for itself is the skill `admin-reporting`.
3. **The page**: `setting:workspace.webRoot`, the built page the server hands to browsers; without it the server answers its API alone. The installed package sets it; change it only for a page built apart.
4. **The worker**: `setting:workspace.worker` (`embedded`, beside the API; `off`, the API alone; `only`, the worker alone). Several processes share the queues, so a busy deployment runs the API and the worker apart. `setting:workspace.workerInterval` (1,000 milliseconds) is how often it looks for work nobody told it of.
5. **TLS and trusted proxies**: For an installed service, `setting:workspace.service.lanHttps` turns on its enrolled private IPv4 HTTPS listener after a restart. For the gateway, use `setting:workspace.gateway.tlsCertificate` and `setting:workspace.gateway.tlsKey`, the PEM files the gateway serves TLS with. Without both, it serves plain HTTP behind something that serves TLS, which is the usual way. The key file is a secret: only its path is set, by the administrator. Behind a TLS-terminating reverse proxy, set `setting:workspace.trustedProxies` (`WORKSPACE_TRUSTED_PROXIES`) to the proxy's IP addresses or CIDR ranges so `X-Forwarded-Proto: https` is honored when an organization requires encrypted connections; headers from unlisted peers are never trusted.
6. **The log**: `setting:workspace.log` (`text` for a person, `json` one object a line for a collector) and `setting:workspace.logLevel` (`error`, `warn`, `info` or `debug`; `debug` writes much more).
7. **Metrics**: `setting:workspace.metrics`, `host:port` of a listener of its own for Prometheus's `/metrics`, such as `127.0.0.1:9464`, which the way in never reaches; and `setting:workspace.metricsToken`, the bearer Prometheus brings, typed by the administrator into the deployment's secrets. Without the token anyone who reaches the listener reads the metrics: say so.
8. **The mobile apps' links**: `setting:workspace.appleApps`, each iOS app as its team id and bundle id (`ABCDE12345.com.example.workspace`), and `setting:workspace.androidApps`, each Android app as its package and its signing certificate's SHA-256 fingerprint (`com.example.workspace@AB:CD:…`). Only then do the apps open the workspace's links.
9. **File covers**, an optional service: `setting:workspace.coversUrl`, its address, `setting:workspace.renderPage`, the built page that draws them, and `setting:workspace.coversDebounceSeconds`, the background settle delay for continuous edits. Without a cover service, files show their type icon.
10. **An organization's portal**: `setting:workspace.embedOrigins`, the organization's own, changed with `capability:admin.setting.change`: the exact HTTPS origins that may host its embedded picker and editor (a local development server may use a loopback HTTP origin). Each origin added can frame the workspace for the organization's people: ask first, naming it.
11. **Product feedback webhook (optional)**: `setting:workspace.feedbackIssueUrl` (`WORKSPACE_FEEDBACK_ISSUE_URL`) mirrors sanitized, PII-free product feedback submissions to an external HTTP/HTTPS issue tracker webhook, with optional bearer credential `setting:workspace.feedbackIssueToken` (`WORKSPACE_FEEDBACK_ISSUE_TOKEN`, kept in deployment secrets and never logged). Feedback is always stored locally in the workspace database even when both are unset.

12. **Model network routes.** The operator sets `setting:workspace.modelProxies` (`WORKSPACE_MODEL_PROXIES`) privately on each API and worker process, then restarts them. The JSON object maps profile names to trusted HTTP, HTTPS or SOCKS5 proxy URLs. Never request, repeat or display those URLs or credentials. A deployment administrator selects an approved profile in Admin → Apps → AI models → Connections and tests the saved route. Choose Direct connection for internal servers. A missing profile must be restored or explicitly replaced before the connection can be used.

## Outside the workspace

On the server's machines: the variables or the deployment file, the TLS files, the Prometheus scrape configuration with its token, and the restart. For the apps' links, the app's team id, bundle id, package and certificate fingerprint come from whoever builds the mobile apps. You have only the administrator's word for all of these.

## Verify

- `capability:admin.setting.list` with scope `deployment` after the restart: the values in effect.
- `capability:workspace.status.get`: the parts running as intended, the worker among them where it should be.
- `capability:admin.monitoring.health.get`: confirm database, storage, bus, worker, queues, outbox lag, disk usage and TLS certificate expiry are healthy.
- The server's own `GET /healthz`, `GET /readyz`, and `GET /workspace-api/health/ready` answer 200 while it serves. Say which of these you read and that you did not see the machine.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Tasks queue and nothing runs them | No process has the worker: `setting:workspace.worker` is `off` everywhere |
| Browsers get no page, only the API | `setting:workspace.webRoot` is not set or points at no built page |
| Prometheus is refused | It does not bring `setting:workspace.metricsToken` as its bearer |
| The apps open links in the browser | Their ids or fingerprints are missing from the two app lists |
| An embedded picker does not load | Its host page's origin is not exactly in `setting:workspace.embedOrigins` |
| `forbidden` on scope `deployment` | The caller is not an administrator of the deployment |

## Undo

Set the variable back, or remove it for its default, and restart; `setting:workspace.embedOrigins` changed with no `value` takes the deployment's again. None of these settings changes stored data.


## HTTPS and device trust

In Admin › Account › HTTPS and device trust, a deployment administrator can use `capability:workspace.https.get` to see the active certificate and last DNS challenge. Use `capability:workspace.https.configure` through the secure configuration form to save the domain, CA email, DNS provider, credential and public TCP port. The credential is write-only. A staging test and a separately confirmed production request use `capability:workspace.https.issue`. Poll the status while the provider responds. Follow the displayed restart notice before using the public URL for sign-in. The service renews production certificates automatically. To stop the listener and forget the DNS credential, confirm `capability:workspace.https.disable`.

For a phone on the enrolled private network, `capability:workspace.https.enroll` creates a five-minute, single-download QR code. For desktop operating systems (macOS, Windows and Linux), `capability:workspace.https.trust` downloads the public root certificate, Apple profile or one-click OS trust script with its SHA-256 fingerprint. The operator compares the SHA-256 fingerprint and grants trust on the receiving device.
