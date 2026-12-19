# syntax=docker/dockerfile:1
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim AS page
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline && pnpm build:render

FROM node:${NODE_VERSION}-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace/services/covers
COPY platform/core /workspace/platform/core
COPY modules/forms/contracts /workspace/modules/forms/contracts
COPY modules/forms/client/headers /workspace/modules/forms/client/headers
COPY modules/media/contracts /workspace/modules/media/contracts
COPY services/covers/package.json services/covers/pnpm-lock.yaml services/covers/pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --prod --frozen-lockfile && pnpm store prune
COPY services/covers/*.ts ./
COPY --from=page /workspace/dist-render /workspace/dist-render
ENV HOST=0.0.0.0 PORT=3020 NODE_ENV=production UNIVER_RENDER_BROWSER=/usr/bin/chromium
USER node
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=5s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","--experimental-strip-types","main.ts"]
