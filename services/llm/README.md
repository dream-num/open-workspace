# Local model service

This optional OpenAI-compatible service runs chat and embeddings on the host CPU by default. The workspace uses it through the **Self-hosted model server** preset. Each chat gets its own context. Tool calls are proposals returned to the caller. The model process never executes a workspace tool.

## Run on a private host

Use Node 24 or later and pnpm 12.29.0. In this directory, run `pnpm install --frozen-lockfile --ignore-scripts` on the target operating system and architecture. This installs only an upstream prebuilt binding for that platform. Runtime compilation and downloads are disabled.

On Apple silicon, `node main.ts --metal` opts chat into GPU offload using the installed binding. Embeddings stay on the CPU. Pass the same flag to `--check-models` to verify the installation. Other platforms reject the flag. On a machine also rendering a meeting, compare against CPU mode before enabling it. To exercise the streaming endpoint, point `WORKSPACE_LLM_METAL_TEST_DIRECTORY` at a directory with the catalog Qwen model and run `node --test service.test.ts`.

Place either or both GGUF files from [the catalog](catalog.ts) in a directory readable by the service. The catalog offers only models whose license allows commercial use (`Apache-2.0` or `MIT`), and records each publisher, pinned revision (`version`), byte count, SHA-256, source URL and license. To inspect the catalog or fetch models with their provenance recorded to `catalog-provenance.json`, run:

```sh
node main.ts --catalog
node main.ts --fetch --directory ./model-assets
```

Copy the verified files (and optional `catalog-provenance.json`) from a connected machine for an offline host. Startup checks every installed model against the catalog before opening the socket. Authenticated `GET /v1/models` returns each installed model with its `context_length` and catalog provenance; authenticated `GET /v1/catalog` lists the full commercial-use catalog and whether each entry is installed.

Set `WORKSPACE_LLM_DIRECTORY` to that directory and supply `WORKSPACE_LLM_SECRET` from a local credential store (at least 32 bytes). Run `node main.ts`. The default URL to enter in **Admin › Apps › AI models** is `http://127.0.0.1:3060/v1`. To run the same service in a container, build with `docker build -f services/llm/Dockerfile .` from the repository root, mount the directory read-only at `/models`, supply the secret at runtime and bind the published port to loopback. The ordinary workspace image contains neither the runtime nor its weights.

## Install beside the workspace

Build for the destination operating system and CPU architecture. Use Node 24 and the pinned pnpm version. The hoisted layout lets npm include the published host binding and its production dependencies in the private service tarball. Restore the frozen versions from a primed store with `--offline` when building without network access.

```sh
(cd services/llm && pnpm install --frozen-lockfile --ignore-scripts --prod --config.node-linker=hoisted)
node apps/server/build-service.mjs llm
npm pack ./services/llm/dist --offline --ignore-scripts
```

Copy the private tarball and at least one GGUF file from the [pinned catalog](catalog.ts) to the destination host. Keep the catalog filenames. The server package supplies the installer. The destination needs its normal tar utility and the Node runtime included with the native workspace package.

```sh
openworkspace add llm --package ./open-workspace-llm-service-0.1.0.tgz --assets ./model-assets --data ./workspace-data
```

The installer verifies the chosen weights and opens them with the bundled native runtime before enrolling the `llm` node. Start or restart the workspace. The model endpoint listens on loopback port 3060 by default. Pass `--port` at enrollment to select another free port. Repeating the command with the same release and selected weights preserves the node. Use a new release when replacing its package or changing which weights are installed.

A deployment administrator can then add the **Self-hosted model server** connection in **Admin › Apps › AI models**, enter `http://127.0.0.1:3060/v1`, and read the credential from `workspace-data/services/llm/provider.key` under the server account. Each organization chooses which model uses to enable. Removing the model node in **Admin › Cluster** stops the supervised listener. A new enrollment requires updating the private connection key in Admin.

To check a private build, set `WORKSPACE_TEST_INSTALLED_LLM` to the service tarball and `WORKSPACE_TEST_LLM_ASSETS` to a directory containing both catalog weights. Run `node apps/server/verify-install.mjs /path/to/installed/bin/open-workspace.mjs` against a disposable workspace with SQLite and PostgreSQL. The drill reads and writes its own data directory and needs a disposable PostgreSQL database for the second run.

## Serving limits

The service accepts one inference at a time and returns HTTP 429 with Retry-After when busy. Qwen chat accepts text, streaming, a bounded JSON grammar and tool proposals within a 4,096-token context. Its size favors short, simple writing. Nomic embeds up to 64 texts of at most 2,048 tokens each and returns 768 floats per text. The provider key is required for all routes, including the model list.

Run `node --test service.test.ts` for the boundary tests. Set `WORKSPACE_LLM_DIRECTORY` to a directory with both catalog weights to also run the real CPU scenario. No prompt, credential or generated text is written to persistent storage by the service.
