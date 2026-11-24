FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@10.18.3
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
RUN pnpm build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/server ./apps/server
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=node:node /app/packages ./packages
ENV APP_ASSET_DIR=/app/apps/web/dist
ENV ELDSTAD_UPLOAD_DIR=/var/lib/eldstad/uploads
RUN install -d -m 0700 -o node -g node /var/lib/eldstad/uploads
USER node
EXPOSE 3000
CMD ["node", "apps/server/dist/index.js"]
