# Snack Overflow Teams bot. Build from the REPO ROOT (bot/ requires ../poll):
#   docker build -t snack-overflow-bot:1.0.0 .
#
# Run (one instance only: the scheduler has no lock, two copies would double-post):
#   docker run -d --name snack-overflow -p 3978:3978 --env-file bot/.env \
#     -e CLIENT_ID=... -e CLIENT_PASSWORD=... -e TENANT_ID=... -e BOT_TYPE=... \
#     -e MONGODB_URI=mongodb://host:27017 -v snack-data:/data snack-overflow-bot:1.0.0

# ---- deps: production node_modules only ----
FROM node:22-alpine AS deps
WORKDIR /app/bot
COPY bot/package.json bot/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=3978 \
    BOT_DATA_DIR=/data/bot \
    POLL_DATA_DIR=/data/poll
WORKDIR /app

COPY --from=deps /app/bot/node_modules ./bot/node_modules
COPY bot/ ./bot/
COPY poll/ ./poll/

# /data holds the JSON fallback storage (used only when MONGODB_URI is unset).
RUN mkdir -p /data/bot /data/poll && chown -R node:node /data /app
USER node
VOLUME /data

WORKDIR /app/bot
EXPOSE 3978
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "require('net').connect(process.env.PORT||3978,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"

# node is PID 1 and handles SIGTERM itself (index.js closes the store), so no init wrapper is needed.
CMD ["node", "index.js"]

#trigger test