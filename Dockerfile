FROM node:22-alpine

WORKDIR /app
COPY package.json client.mjs oauth.mjs tools.mjs index.mjs ./

ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    HOST=0.0.0.0 \
    PORT=8787

EXPOSE 8787

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1

CMD ["node", "index.mjs", "--http"]
