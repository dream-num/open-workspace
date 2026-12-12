# syntax=docker/dockerfile:1
#
# The workspace in one image: the server, and the built page it hands to browsers at / (WORKSPACE_WEB_ROOT). The
# data directory is /data; with PostgreSQL the workspace's records are in the database and /data keeps uploaded and
# converted files and the key secrets are sealed with. compose.yaml runs it beside PostgreSQL. The guide is
# docs/guides/installation.md, section "Running it in a container".
#
#   docker build -t open-workspace .
#   docker run --init -p 127.0.0.1:3010:3010 -v workspace-data:/data open-workspace
#
# Building the editors needs about 5 GB of memory: give Docker 8 GB.

ARG NODE_VERSION=24

FROM rust:1.96-slim-bookworm AS rust-builder
WORKDIR /workspace
COPY engines ./engines
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo build --manifest-path engines/Cargo.toml --workspace --locked --release

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /workspace
# pnpm in the version package.json names.
# The packages are fetched from the lockfile alone, so this layer is reused, and cached on CI, until the lockfile
# changes; the source comes after it.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm fetch
COPY . .
COPY --from=rust-builder /workspace/engines/target/release/*.so /tmp/engines/
RUN node --input-type=module -e 'import { engines } from "./scripts/engines.mjs"; import { copyFileSync } from "node:fs"; for (const e of engines()) if (e.kind === "napi") copyFileSync("/tmp/engines/lib"+e.crate.replaceAll("-","_")+".so", e.dir+"/"+e.name+".node")'
# Every feature, or those --build-arg WORKSPACE_FEATURES=office,mail names besides the core (scripts/features.mjs).
ARG WORKSPACE_FEATURES
RUN pnpm install --frozen-lockfile --prefer-offline
# A deployment's own browser license, when it has one. It is the page's, which every browser receives anyway;
# without it the page uses the development license that comes with the repository.
ARG VITE_UNIVER_LICENSE
RUN pnpm build
# Only what the server runs with, from the packages already fetched: no compilers, test tools or test databases.
# pnpm can retain orphaned dev packages in an existing virtual store after a --prod install.
# Start the production dependency tree empty. The external pnpm package cache serves this offline install.
RUN find . -type d -name node_modules -prune -exec rm -rf '{}' + \
    && CI=true pnpm install --frozen-lockfile --prod --offline \
    && rm -rf services/covers render-page

FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3010 \
    WORKSPACE_DATA=/data \
    WORKSPACE_WEB_ROOT=/workspace/dist
WORKDIR /workspace
COPY --from=build --chown=node:node /workspace /workspace
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3010
# Ready means the database answers and the server is not shutting down (GET /workspace-api/health/ready).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/workspace-api/health/ready`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The server closes cleanly on SIGTERM (apps/api/src/main.ts). Run it with --init, or `init: true` in compose, so
# that something reaps the processes it starts.
CMD ["node", "--experimental-strip-types", "apps/api/src/main.ts"]
