FROM node:22-alpine

RUN apk add --no-cache tzdata
ENV TZ=UTC

WORKDIR /app

# Install deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install tsx

# Copy source
COPY src/ ./src/
COPY tsconfig.json ./

# Data volume for SQLite
RUN mkdir -p /app/data

ENV BRAINDB_PORT=3197
ENV BRAINDB_PATH=/app/data/memories.db

# Cleanup cron: daily at 03:00
RUN echo '0 3 * * * cd /app && npx tsx src/cleanup-cron.ts >> /app/data/cleanup.log 2>&1' > /etc/crontabs/root && \
    chmod 600 /etc/crontabs/root

EXPOSE 3197

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://localhost:3197/health || exit 1

CMD ["sh", "-c", "crond -b -l 8 && exec npx tsx src/api.ts"]
