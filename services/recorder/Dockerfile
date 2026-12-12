# syntax=docker/dockerfile:1
# The optional recorder (services/recorder/README.md). Built from the repository root, with an LGPL build of FFmpeg:
#   docker build -f services/recorder/Dockerfile --build-arg FFMPEG_URL=… --build-arg FFMPEG_SHA256=… -t open-workspace-recorder .
# FFmpeg is fetched as a static LGPL build (configured without --enable-gpl and --enable-nonfree, with libopus and
# libvpx; RTC-054, decision 0019), from the address given and checked against the digest given: the build refuses to
# go on without both, so that no image ships an FFmpeg nobody chose and recorded in docs/licenses.md.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim
ARG FFMPEG_URL
ARG FFMPEG_SHA256
RUN test -n "$FFMPEG_URL" && test -n "$FFMPEG_SHA256" || { echo "Give FFMPEG_URL and FFMPEG_SHA256 of an LGPL build of FFmpeg." >&2; exit 1; }
ADD --checksum=sha256:${FFMPEG_SHA256} ${FFMPEG_URL} /tmp/ffmpeg.tar.xz
COPY services/recorder/check-ffmpeg.mjs /usr/local/libexec/check-recorder-ffmpeg.mjs
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils && rm -rf /var/lib/apt/lists/* \
    && mkdir /opt/ffmpeg && tar -xJf /tmp/ffmpeg.tar.xz -C /opt/ffmpeg --strip-components=1 && rm /tmp/ffmpeg.tar.xz \
    && ln -s /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg && ln -s /opt/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe \
    && node /usr/local/libexec/check-recorder-ffmpeg.mjs
WORKDIR /workspace/services/recorder
COPY platform/core /workspace/platform/core
COPY services/recorder/package.json services/recorder/pnpm-lock.yaml services/recorder/pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --prod --frozen-lockfile
COPY services/recorder/*.ts ./
ENV HOST=0.0.0.0 PORT=3040 NODE_ENV=production WORKSPACE_RECORDING_DIRECTORY=/var/lib/recorder WORKSPACE_RECORDING_PORTS=52000-52199
RUN mkdir -p /var/lib/recorder && chown node /var/lib/recorder
USER node
# The control endpoint, for the workspace alone, and the RTP ports, for the media service alone.
EXPOSE 3040 52000-52199/udp
HEALTHCHECK --interval=30s --timeout=5s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","--experimental-strip-types","main.ts"]
