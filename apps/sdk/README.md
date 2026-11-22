# Extension SDK

This package validates a versioned extension manifest and supplies its TypeScript declarations. The public entry point is `defineExtension`. A company can build its package in its own repository and hand the resulting JSON to the deployment administrator. The host checks the same manifest contract when it starts.

The [Northstar example](example/extension.mjs) adds a brand, a navigation link and a file action for review copies. Its company rule permits documents and spreadsheets. Every label has an English and a Simplified Chinese version. Copy the example directory to try it outside this repository. Pack the SDK with `pnpm --dir apps/sdk pack --pack-destination /tmp`, install that tarball in the example with `npm install --offline --ignore-scripts /tmp/open-workspace-extension-sdk-0.1.0.tgz`, then run `npm run build`. This creates `workspace-extension.json`.

## Install the extension

From the workspace deployment, run the following commands with its configured data directory. The source package builds in the company repository. Only the generated JSON is installed.

```sh
pnpm extensions install --data /srv/workspace/data /path/to/workspace-extension.json
pnpm extensions list --data /srv/workspace/data
```

Restart each server using that deployment. If the deployment explicitly selects modules with `WORKSPACE_MODULES`, include `northstar` and `files`. Drive shows the extension's brand, navigation and eligible file actions. The registered command also appears on HTTP, CLI and MCP. It applies the caller's normal file permissions and the extension's file-kind rule. Each organization can switch the service off in Admin.

For a new release, change the manifest version and rebuild the external package. Supply the version currently installed when upgrading, disabling, enabling or uninstalling, and restart the servers after each change.

```sh
pnpm extensions upgrade --data /srv/workspace/data /path/to/new/workspace-extension.json 1.0.0
pnpm extensions disable --data /srv/workspace/data northstar 1.1.0
pnpm extensions enable --data /srv/workspace/data northstar 1.1.0
pnpm extensions uninstall --data /srv/workspace/data northstar 1.1.0
```

Upgrade preserves the enabled or disabled state. The host validates compatibility before recording a release. Uninstall removes the extension from the running catalog after restart. Created files and audit records stay in their original workspace. A trusted deployment operator can restore an earlier compatible release using its original manifest and the currently installed version.
