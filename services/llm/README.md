# Local model service

This optional OpenAI-compatible service runs chat and embeddings on the host CPU. The workspace uses it through the **Self-hosted model server** preset. Each chat gets its own context. Tool calls are proposals returned to the caller. The model process never executes a workspace tool.

## Run on a private host

Use Node 24 or later and pnpm 10.33.4. In this directory, run `pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts` on the target operating system and architecture. This installs only an upstream prebuilt binding for that platform. Runtime compilation, downloads and GPU layer offload are disabled.

Place either or both GGUF files from [the catalog](catalog.ts) in a directory readable by the service. The catalog records each publisher, pinned revision, byte count, SHA-256 and license. Copy the files from a connected machine for an offline host. Startup checks every installed model against the catalog before opening the socket.

Set `WORKSPACE_LLM_DIRECTORY` to that directory and supply `WORKSPACE_LLM_SECRET` from a local credential store (at least 32 bytes). Run `node main.ts`. The default URL to enter in **Admin › Apps › AI models** is `http://127.0.0.1:3060/v1`. To run the same service in a container, build with `docker build -f services/llm/Dockerfile .` from the repository root, mount the directory read-only at `/models`, supply the secret at runtime and bind the published port to loopback. The ordinary workspace image contains neither the runtime nor its weights.

## Serving limits

The service accepts one inference at a time and returns HTTP 429 with Retry-After when busy. Qwen chat accepts text, streaming, a bounded JSON grammar and tool proposals within a 4,096-token context. Its size favors short, simple writing. Nomic embeds up to 64 texts of at most 2,048 tokens each and returns 768 floats per text. The provider key is required for all routes, including the model list.

Run `node --test service.test.ts` for the boundary tests. Set `WORKSPACE_LLM_DIRECTORY` to a directory with both catalog weights to also run the real CPU scenario. No prompt, credential or generated text is written to persistent storage by the service.
