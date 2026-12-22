FROM node:24-slim AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

FROM workspace AS build
RUN pnpm install --frozen-lockfile --filter @outreach/api... --filter outreach-assistant
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @outreach/shared build && pnpm --filter @outreach/api build

FROM workspace AS production-deps
RUN pnpm install --frozen-lockfile --prod --filter @outreach/api...

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps /app/ ./
COPY --from=build /app/packages/shared/dist/src packages/shared/dist/src
COPY --from=build /app/apps/api/dist apps/api/dist
USER node
CMD ["sh", "-c", "node apps/api/dist/db/migrate.js && exec node apps/api/dist/index.js"]
