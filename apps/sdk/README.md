# Extension SDK

This package validates a versioned extension manifest and supplies its TypeScript declarations. The public entry point is `defineExtension`. A company can build its package in its own repository and hand the resulting JSON to the deployment administrator. The host checks the same manifest contract when it starts.

The [Northstar example](example/extension.mjs) adds a brand, a navigation link and a file action for review copies. Its company rule permits documents and spreadsheets. Every label has an English and a Simplified Chinese version. Copy the example directory to try it outside this repository. Pack the SDK with `pnpm --dir apps/sdk pack --pack-destination /tmp`, install that tarball in the example with `npm install --offline --ignore-scripts /tmp/open-workspace-extension-sdk-0.1.0.tgz`, then run `npm run build`. This creates `workspace-extension.json`.
