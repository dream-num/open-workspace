# syntax=docker/dockerfile:1
# The optional media service (services/media/README.md). Built from the repository root:
#   docker build -f services/media/Dockerfile -t open-workspace-media .
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim
WORKDIR /workspace/services/media
COPY platform/core /workspace/platform/core
COPY services/media/package.json services/media/pnpm-lock.yaml services/media/pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
# mediasoup's install step fetches the worker prebuilt for this platform and kernel. The image has no compiler on
# purpose: where no prebuilt worker exists the build stops here, instead of compiling one for half an hour.
RUN pnpm install --prod --frozen-lockfile && pnpm store prune \
    && test -x node_modules/mediasoup/worker/out/Release/mediasoup-worker
COPY services/media/*.ts ./
ENV HOST=0.0.0.0 PORT=3030 NODE_ENV=production WORKSPACE_RTC_PORTS=44000
USER node
# The control endpoint, for the workspace alone, and the media ports of up to four workers, for the people in calls.
EXPOSE 3030 44000-44003/udp 44000-44003/tcp
HEALTHCHECK --interval=30s --timeout=5s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","--experimental-strip-types","main.ts"]
