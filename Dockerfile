# Stage 1: build the self-contained zero-dependency CLI bundle
FROM node:24-slim AS builder

WORKDIR /src
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json README.md LICENSE ./
COPY prices ./prices
COPY packages ./packages
COPY tools ./tools

RUN pnpm install --frozen-lockfile && pnpm build

# Stage 2: minimal runtime image with built-in node:sqlite
FROM node:24-slim

WORKDIR /app
COPY --from=builder /src/packages/cli/dist/cli.js /app/cli.js

RUN mkdir -p /data && chown -R node:node /data /app
USER node

ENV QUOTAWARDEN_HOME=/data
VOLUME ["/data"]
EXPOSE 4318

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4318/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/cli.js"]
CMD ["hub", "start", "--host", "0.0.0.0", "--port", "4318"]
