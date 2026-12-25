# syntax=docker/dockerfile:1
# Multi-stage build: compile with dev dependencies, ship only production dependencies and dist/.

FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Optional: behind a TLS-intercepting proxy, pass its CA with
#   docker build --secret id=extra_ca,src=/path/to/ca.pem .
# The secret is only mounted for the install step and never stored in a layer.
FROM base AS build
RUN --mount=type=secret,id=extra_ca,required=false \
    NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm build
# Web console (ADR 0034). It bundles the documentation, and emits its own licence notices.
COPY LICENSE ./
COPY docs ./docs
COPY console ./console
RUN pnpm console:build

FROM base AS prod-deps
RUN --mount=type=secret,id=extra_ca,required=false \
    NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca pnpm install --frozen-lockfile --prod

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
LABEL org.opencontainers.image.title="Praetor LLM" \
      org.opencontainers.image.source="https://github.com/Praetor-LLM/praetora" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/console/dist ./console/dist
# SQL migrations, applied by `node dist/database/migrate.js`.
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node package.json LICENSE THIRD_PARTY_NOTICES.md ./
USER node
EXPOSE 3000
# Liveness probe without extra tooling in the image.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
