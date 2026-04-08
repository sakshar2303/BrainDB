FROM oven/bun:latest

RUN apt-get update -qq && apt-get install -y -qq cron wget && rm -rf /var/lib/apt/lists/*

ENV TZ=UTC

WORKDIR /app

# Install deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile 2>/dev/null || bun install

# Copy source
COPY src/ ./src/
COPY tsconfig.json ./

# Data volume for SQLite
RUN mkdir -p /app/data

ENV BRAINDB_PORT=3197
ENV BRAINDB_PATH=/app/data/memories.db

EXPOSE 3197

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://localhost:3197/health || exit 1

CMD ["bun", "run", "src/server.ts"]
