FROM node:24.23.0-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit && npm cache clean --force
COPY server.mjs auth.mjs ./
COPY public/ ./public/
USER node
ENV NODE_ENV=production
EXPOSE 12212
CMD ["node", "server.mjs"]
