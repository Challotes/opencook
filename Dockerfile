# Node 24 LTS (supported to 2028-04-30); Node 20 went end-of-life 2026-04-30.
# The Debian codename is pinned (bookworm, same OS as the old node:20-slim), so
# a Node change never silently brings an OS change too. Node 26 would need a
# better-sqlite3 major upgrade first. DECISIONS "Runtime: Node 24".
FROM node:24-bookworm-slim

# Record the exact Node / npm the floating tag resolved to, in the build log.
RUN node --version && npm --version

WORKDIR /app

# Install build dependencies for better-sqlite3 native module
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# NOTE: /data is provided by a Railway Volume (configured in the Railway dashboard),
# NOT a Docker VOLUME instruction — Railway rejects `VOLUME` at build time.
ENV DATABASE_PATH=/data/local.db
ENV NODE_ENV=production

EXPOSE 3000

# `npm start` runs the `prestart` hook (scripts/seed-if-empty.mjs) first — it
# seeds the genesis DB into the volume on first boot (copy-if-empty; never
# overwrites a DB with posts) — then `next start`. npm sequences the two, so no
# shell `;` is needed. (railway.toml's startCommand overrides this CMD on Railway
# but is also "npm start", so seeding happens either way via the prestart hook.)
CMD ["npm", "start"]
