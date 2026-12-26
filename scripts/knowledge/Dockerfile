FROM node:24.23.0-bookworm-slim
WORKDIR /srv
COPY knowledge.cjs ./
COPY public/ ./public/
USER 33879:33879
ENV NODE_ENV=production AGORA_KNOWLEDGE_CONTAINER=1
ENTRYPOINT ["node", "/srv/knowledge.cjs"]
CMD ["serve", "/state", "8789"]
