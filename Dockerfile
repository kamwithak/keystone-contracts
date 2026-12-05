# ksUSD keeper.
#
# An explicit Dockerfile rather than platform auto-detection, for one reason:
# `tsx` is a devDependency and the keeper is TypeScript executed directly, so
# any builder that helpfully sets NODE_ENV=production and prunes dev
# dependencies produces an image that dies at startup. `npm ci` here is
# unconditional and includes them.

FROM node:22-slim

WORKDIR /app

# Dependencies first so a code change doesn't reinstall the world.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Anything the keeper must not lose lives on the mounted volume, not the
# container filesystem. Overridable, but these are the defaults the deploy docs
# assume.
ENV KEEPER_STATE_FILE=/data/keeper-state.json \
    KEEPER_AUDIT_FILE=/data/keeper-audit.jsonl \
    KEEPER_EVENT_FILE=/data/keeper-events.jsonl \
    KEEPER_KILL_FILE=/data/.keeper-kill \
    NODE_ENV=production

# Run node directly. An npm-run wrapper does not reliably forward SIGTERM, and
# the graceful shutdown is load-bearing here: it finishes the current tick and
# flushes in-flight transaction state. A swallowed signal is what a
# double-submit looks like.
CMD ["node", "node_modules/.bin/tsx", "scripts/keeper/index.ts"]
