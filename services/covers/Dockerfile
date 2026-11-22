# syntax=docker/dockerfile:1
#
# The covers service in an image of its own (decision 0016): Univer's render page in a headless Chromium, which the
# workspace reaches by WORKSPACE_COVERS_SERVICE_URL. The workspace's image carries no browser; this one does. The
# render page is built from the repository, so the image is built from the repository's root:
#
#   docker build -f services/covers/Dockerfile -t open-workspace-covers .
#   docker run --init -p 127.0.0.1:3020:3020 open-workspace-covers
#
# compose.yaml starts it with the profile `covers`.

ARG NODE_VERSION=22

# The render page, built by the workspace's own install, as `pnpm build:render` builds it.
FROM node:${NODE_VERSION}-bookworm-slim AS page
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --prefer-offline
# A deployment's own browser license, when it has one; the workspace hands the page its license with each cover too.
ARG VITE_UNIVER_LICENSE
RUN pnpm build:render

FROM node:${NODE_VERSION}-bookworm-slim
# Chromium from Debian, and fonts that cover Latin, Chinese, Japanese and Korean text, so covers show what editors show.
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3020 \
    COVERS_RENDER_PAGE=/covers/render-page \
    UNIVER_RENDER_BROWSER=/usr/bin/chromium
WORKDIR /covers
RUN corepack enable
# The service's own packages, from its own lockfile: none of the workspace's.
COPY services/covers/package.json services/covers/pnpm-lock.yaml services/covers/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY services/covers/src ./src
COPY --from=page /workspace/dist-render ./render-page
USER node
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--experimental-strip-types", "--no-warnings=ExperimentalWarning", "src/main.ts"]
