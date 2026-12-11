FROM gcr.io/distroless/nodejs22-debian13:nonroot
WORKDIR /app
COPY --chown=65532:65532 server.mjs odsay.mjs ./
ENV NODE_ENV=production MCP_LISTEN_ADDR=0.0.0.0 MCP_PORT=8000
EXPOSE 8000
CMD ["server.mjs"]
