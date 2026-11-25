# Open Workspace

Open Workspace is a self-hosted workspace where people and AI agents work on the same files. Open a spreadsheet in your browser, ask your agent to add a forecast, then edit its assumptions yourself. Both use the same Univer spreadsheet engine. The formulas, permissions and edit history belong to the file.

**Developer preview.** Start with Drive, the Office editors and an MCP client on your own machine. You can also install workspace apps, connect your organization's identity provider and build on the HTTP API. See the [roadmap](docs/roadmap.md) for the state of each module.

[Run locally](#run-locally) · [Try it with an agent](#try-it-with-an-agent) · [Self-hosting](docs/guides/installation.md) · [Documentation](docs/README.md) · [License](#license)

## Run locally

Use Node.js 24 or later and pnpm 10.33.4.

```sh
git clone https://github.com/dream-num/open-workspace.git
cd open-workspace
pnpm install --frozen-lockfile
pnpm dev
```

Keep **Office** enabled when the installer asks which features to include. Open the URL printed by Vite and create a spreadsheet in Drive. The default server stores your files locally and uses SQLite. Local mode treats everyone who can reach the server as the same owner. For a shared deployment, [set up accounts](docs/guides/accounts.md).

## Try it with an agent

1. In the workspace, open **Account → Connect an AI assistant**. Copy the configuration for your client. For Claude Code on the default local server, use the following command.

   ```sh
   claude mcp add --transport http workspace 'http://127.0.0.1:3010/workspace-api/mcp'
   ```

2. Send this request in your connected client.

   > Create a spreadsheet named “Event budget” in my workspace. Put Item and Cost in A1 and B1, Venue and 300 in row 2, Catering and 200 in row 3, and Total in A4. Put the formula `=SUM(B2:B3)` in B4. Read B4 back to me.

3. Open **Event budget** in Drive. The total should be **500**. Change the catering cost to **250** in the browser, let it save, then ask the agent to read B4 again. It should return **550**.

On a workspace with accounts, authorize the client when prompted. Its access follows your grant and your permissions on each file. The [MCP guide](docs/guides/mcp.md) covers tool discovery, HTTP calls and the CLI.

## What you can build

| Start with | What you can do |
| --- | --- |
| [Drive](modules/drive/README.md) and [Office](modules/office/README.md) | Organize and share files. Edit documents, pageless smart docs, spreadsheets, slides, smart tables, whiteboards and PDFs in the browser. Import and export Office files through the workspace server. |
| [Sites](modules/sites/README.md) and Sheets | Publish an internal page with a form bound to a spreadsheet table. A teammate can add a record from the page using their own file permissions, and you can open that record in Sheets. |
| [Flows](modules/automation/README.md) | Run a workspace action when a declared event occurs. Inspect the steps and results of a run. |
| [Workspace Copilot](modules/copilot/README.md) | Give the built-in assistant context from the app you have open. Administrators choose the model connection and enable the AI features their organization uses. |
| [Calendar](modules/calendar/README.md), [Mail](modules/mail/README.md) and [Chat](modules/chat/README.md) | Manage calendars and events, connect a mailbox, or run team conversations with a Matrix homeserver. The module guides describe which providers and services each app needs. |

## Self-hosting

A personal installation can use the default SQLite database. For a team, the server also supports PostgreSQL, workspace-managed accounts and OpenID Connect. Docker Compose builds the web app and API and runs them alongside PostgreSQL. Optional services handle work such as rendering file covers and carrying meeting audio and video.

- [Install with Docker, configure storage and back up your data](docs/guides/installation.md)
- [Configure accounts, identity providers and service accounts](docs/guides/accounts.md)
- [Configure the Univer SDK for a deployment on your own domain](docs/decisions/0007-development-license.md)

## Extend and contribute

Each module owns its client, server and capabilities. An MCP tool and its HTTP endpoint share an implementation, so a new capability can serve a browser, an agent or a script. Start with the [extension guide](docs/guides/extending.md) to add an app, server module or tool. The [architecture](docs/architecture.md) describes package boundaries, and the [repository guide](AGENTS.md) explains how to contribute and run `pnpm verify`.

## License

Open Workspace's original source code and documentation are available under the [MIT License](LICENSE). You may use, modify and distribute them commercially under its terms.

The Univer SDK packages and other third-party components keep their respective licenses. The bundled Univer development license covers `localhost` and `127.0.0.1`. To deploy the licensed Office features on your own domain, configure your own Univer licenses. See the [SDK license setup](docs/decisions/0007-development-license.md) and [third-party notices](docs/licenses.md).
