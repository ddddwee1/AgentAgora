FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client procps \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/agora
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json vitest.config.ts ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && install -d -o node -g node /home/node/.agora /home/node/.local /workspace \
    && chown node:node /opt/agora
COPY --chown=node:node packages/ ./packages/
USER node
RUN pnpm install --frozen-lockfile && pnpm build && chmod +x packages/cli/dist/bin.js
ENV AGORA_HOME=/home/node/.agora NPM_CONFIG_PREFIX=/home/node/.local
ENV PATH=/home/node/.local/bin:$PATH
RUN mkdir -p /home/node/.local/bin && ln -s /opt/agora/packages/cli/dist/bin.js /home/node/.local/bin/agora
WORKDIR /workspace
CMD ["bash"]
