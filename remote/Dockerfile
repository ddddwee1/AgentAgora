FROM node:24.23.0-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit && npm cache clean --force
COPY server.mjs auth.mjs accounts.mjs admin.mjs grants.mjs agent-api.mjs ./
COPY public/ ./public/
RUN install -d -m 0700 -o node -g node /var/lib/agora /var/lib/agora-accounts
USER node
ENV NODE_ENV=production
EXPOSE 12212
CMD ["node", "server.mjs"]
