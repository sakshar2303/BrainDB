# 1. Base stage
FROM oven/bun:1 AS base
WORKDIR /app

# 2. Dependencies stage
FROM base AS install
RUN mkdir -p /temp/prod
COPY package.json bun.lock /temp/prod/
RUN cd /temp/prod && bun install --frozen-lockfile --production

# 3. Final release stage
FROM base AS release
RUN apt-get update -qq && apt-get install -y -qq cron wget && rm -rf /var/lib/apt/lists/*

ENV TZ=UTC
ENV NODE_ENV=production

# Copy production dependencies
COPY --from=install /temp/prod/node_modules node_modules

# Copy source code and config files
COPY src/ ./src/
COPY package.json tsconfig.json ./

# Data volume for SQLite
RUN mkdir -p /app/data && chown -R bun:bun /app/data

USER bun

ENV BRAINDB_PORT=3197
ENV BRAINDB_PATH=/app/data/memories.db

EXPOSE 3197

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://localhost:3197/health || exit 1

CMD ["bun", "run", "src/server.ts"]
