ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
FROM ${NODE_IMAGE} AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html tsconfig.json vite.config.ts ./
COPY scripts ./scripts
COPY server ./server
COPY shared ./shared
COPY tests ./tests
COPY web ./web
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/shared ./shared
# Visual review shares the browser's projection and WebP parsing code.
COPY --from=build /app/web/player/draw-scene.ts /app/web/player/load-game.ts ./web/player/
RUN node --input-type=module -e "await import('./server/generation/worker.ts')"
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 4173
CMD ["node", "server/main.ts"]
