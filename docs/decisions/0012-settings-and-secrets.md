# 0012 Settings, secrets and the first administrator

Date: 2026-11-20. Status: accepted. Builds section 12 of the [architecture](../architecture.md#12-configuration-environment-and-admin) (package W6) and settles its open parameter "Secret store".

## Context

Package W6 needed the configuration service the architecture describes: definitions declared by modules, values resolved through the deployment, the organization, the installation and the person, limits that only narrow, versions a change saves against, secrets that never come back, and an Admin that changes settings without writing host files. Four choices had alternatives: where secrets are kept, what Admin may change, what "the organization" is before W4 brings organizations, and how the first administrator is named.

## Decision

1. **Secrets are sealed in the workspace's database**, with AES-256-GCM, under the key `WORKSPACE_SECRET_KEY` gives, or else a key the server keeps in its data directory, readable by its owner only. A setting holds a reference to its secret. The alternative, a sealed file per server, would give every server of a PostgreSQL deployment its own secrets; with the database, a deployment of several servers needs only to give them one key.
2. **Admin changes what is kept in the database, and shows the rest.** The deployment's own settings come from its environment and its deployment file, are read when the server starts, and are shown in Admin as they are, with the variable that sets them. The organization's, an installation's and a person's are kept in the database and changed through the configuration service.
3. **Until W4, the organization is the workspace**, `default`: settings for "this organization" are kept under the workspace's id, which W4 maps onto the first organization.
4. **The first administrator is named by address, from the server's machine**: `pnpm admin:first ada@example.com` records the address, which becomes its person's when they first sign in with it verified by the provider. The command refuses to run once there is an administrator. A workspace of one's own needs none: its one person administers it. Administering is a scope, `admin`, on the principal, so the capability pipeline refuses Admin's capabilities to everyone else, and they are served over HTTP and never to MCP clients.

## Consequences

- A deployment that loses its secret key cannot open its secrets; they read as not set, and are written again. The installation guide says to back the key up with the data.
- The page knows who administers from the session's scopes and offers Admin to them alone; the server refuses the others whatever the page shows.
- Organization administrators, who change their own organization's settings and nobody else's, come with W4 and the roles of W5 (AT-40).
