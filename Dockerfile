FROM node:26-trixie-slim AS toolchain
WORKDIR /app
COPY package.json ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/package.json
COPY packages/protocol/package.json packages/protocol/package.json

FROM toolchain AS production-dependencies
RUN pnpm install --prod --frozen-lockfile

FROM toolchain AS build
COPY tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
RUN pnpm build
RUN find apps/server/dist packages/protocol/dist \( -name '*.test.js' -o -name '*.test.js.map' \) -delete

FROM node:26-trixie-slim
ARG ELDSTAD_REVISION
ARG ELDSTAD_VERSION
ARG ELDSTAD_SOURCE=https://github.com/joch/eldstad
LABEL org.opencontainers.image.source=$ELDSTAD_SOURCE \
      org.opencontainers.image.revision=$ELDSTAD_REVISION \
      org.opencontainers.image.licenses=Elastic-2.0
WORKDIR /app
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=production-dependencies /app/apps/server ./apps/server
COPY --from=production-dependencies /app/packages/protocol ./packages/protocol
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/migrations ./apps/server/migrations
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY LICENSE ./
ENV NODE_ENV=production
ENV ELDSTAD_REVISION=$ELDSTAD_REVISION
ENV ELDSTAD_VERSION=$ELDSTAD_VERSION
ENV APP_ASSET_DIR=/app/apps/web/dist
ENV ELDSTAD_UPLOAD_DIR=/var/lib/eldstad/uploads
RUN install -d -m 0700 -o node -g node /var/lib/eldstad/uploads
USER node
EXPOSE 3000
CMD ["node", "apps/server/dist/index.js"]
