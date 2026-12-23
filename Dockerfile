# syntax=docker/dockerfile:1.7

# ============================================================================
# Stage 1: Full Dependency Install & Production Client + Server Build
# ============================================================================
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html server.ts ./
COPY scripts ./scripts
COPY shared ./shared
COPY server ./server
COPY src ./src

# Builds Vite client -> dist/ AND esbuild backend + worker -> dist-server/
RUN npm run build

# ============================================================================
# Stage 2: Production-Only Node Dependencies
# ============================================================================
FROM node:22-slim AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ============================================================================
# Stage 3: Minimal Non-Root Cloud Run / Container Runtime Image
# ============================================================================
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080

RUN mkdir -p /app/data && chown -R node:node /app

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/dist-server ./dist-server
COPY --from=builder --chown=node:node /app/server/db/migrations ./server/db/migrations

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist-server/server.mjs"]
