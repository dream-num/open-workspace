# syntax=docker/dockerfile:1
# The optional call voice service (services/call-voice/README.md). Built from the repository root:
#   docker build -f services/call-voice/Dockerfile -t open-workspace-call-voice .
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim
# The SHA-256 of the prebuilt Opus addon, for a platform check-opus.mjs records none for: give it after checking it.
ARG OPUS_SHA256=
WORKDIR /workspace/services/call-voice
COPY platform/core /workspace/platform/core
COPY services/call-voice/package.json services/call-voice/pnpm-lock.yaml services/call-voice/pnpm-workspace.yaml services/call-voice/check-opus.mjs ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
# The Opus addon's install step fetches the binary prebuilt for this platform, Node and C library. The image has no
# compiler on purpose: where no prebuilt binary exists the build stops here, instead of shipping a service that
# says it decodes and cannot. The binary is accepted only by its SHA-256, and must load.
RUN pnpm install --prod --frozen-lockfile && pnpm store prune \
    && OPUS_SHA256="$OPUS_SHA256" node check-opus.mjs \
    && node -e "const {OpusEncoder}=require('@discordjs/opus');new OpusEncoder(16000,1)"
COPY services/call-voice/*.ts ./
ENV HOST=0.0.0.0 PORT=3070 NODE_ENV=production WORKSPACE_CALL_VOICE_PORTS=53000-53199
USER node
# The control endpoint and the stream, for the workspace alone, and the RTP ports, for the media service alone.
EXPOSE 3070 53000-53199/udp
HEALTHCHECK --interval=30s --timeout=5s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","--experimental-strip-types","main.ts"]
