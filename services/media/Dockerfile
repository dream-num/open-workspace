# The optional media service of calls (services/media): mediasoup's prebuilt worker, fetched by its install script.
# Built and started on its own, beside the workspace or on a machine of its own (decision 0016).
FROM node:22-bookworm-slim
WORKDIR /service
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY src ./src
# The control endpoint listens inside the container's network; publish it only to the workspace, never to the Internet.
ENV WORKSPACE_RTC_MEDIA_HOST=0.0.0.0 WORKSPACE_RTC_LISTEN_IP=0.0.0.0
EXPOSE 3020
USER node
CMD ["node", "--experimental-strip-types", "--no-warnings=ExperimentalWarning", "src/main.ts"]
