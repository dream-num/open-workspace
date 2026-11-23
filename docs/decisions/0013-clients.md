# 0013. Phones through form factors; native apps on published protocols

Status: accepted, 2026-11-21.

## Context

The owner wants the workspace on phones: first as the web page, later as iOS and Android apps built in repositories of their own. Univer, which draws every editor, already solves the phone inside its products: each product and most features have a mobile interface, registered in place of the desktop one under the same name (53 such plugins in Univer 1.5.2). Its editors have no native SDK.

## Decision

1. **The page has form factors, desktop and mobile, and everything that draws registers its part per form factor.** An app may register a mobile page, a kind of file a mobile editor or view, an editor that it draws its own controls on a phone. What registers nothing for phones is shown in its desktop form. The form factor follows the screen and a person may fix it.
2. **The Office editors follow Univer's rule directly.** On a phone each registers Univer's mobile workbench and swaps every desktop interface plugin for its mobile part by name; a desktop interface without one is left out. All editors take part from the start; the initial 1.5.2 PDF editor used its desktop form until Univer released its mobile UI in 1.6.0.
3. **Native apps are clients in their own repositories and use only published protocols**: the capabilities over HTTP with OpenAPI, OAuth 2.1 for apps, a live channel carrying the event envelope, push through a notifications module, resumable uploads, file links the apps claim, and the page's mobile editors in a WebView for documents. No route exists for them alone.
4. **The protocols change by rules**: additive within a version, a new version beside the old for anything else, old versions served for two releases, and each release publishes its OpenAPI, event definitions and contract tests.
5. **Sign-in for apps comes forward**: the OAuth authorization server, planned in W9 for programs, is built as its own package beside W4, so that apps can start.

## Consequences

- A module that wants a better phone form adds parts; it never forks its desktop code. The editor shell needs no change for a new product that registers Univer's mobile plugins.
- Features Univer has no mobile part for are missing on phones until a release adds them; the list is kept in [design/clients.md](../design/clients.md).
- The native repositories can start with sign-in (K1) and the existing capabilities, and follow K2 to K5 as they land.
- The links to files become `/d/<id>`, which the server answers for every client; the page's `#/` addresses stay its own.
