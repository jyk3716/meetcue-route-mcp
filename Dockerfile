FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node server.mjs odsay.mjs ./
ENV NODE_ENV=production MCP_LISTEN_ADDR=0.0.0.0 MCP_PORT=8000
USER node
EXPOSE 8000
CMD ["node", "server.mjs"]
