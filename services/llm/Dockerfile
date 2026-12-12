# Build using the repository root as the context. Weights are supplied on a separate read-only volume.
FROM node:24-bookworm-slim
WORKDIR /workspace/services/llm
COPY services/llm/package.json services/llm/pnpm-lock.yaml services/llm/pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --frozen-lockfile --ignore-scripts --prod
COPY services/llm/*.ts ./
USER node
ENV HOST=0.0.0.0 PORT=3060 WORKSPACE_LLM_DIRECTORY=/models
EXPOSE 3060
CMD ["node", "main.ts"]
