FROM docker.io/library/node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json build.mjs ./
COPY src ./src
COPY static ./static
RUN npm run build && npm prune --omit=dev

FROM docker.io/library/node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    MONOLOGUE_DATA_DIR=/data \
    MONOLOGUE_DB_PATH=/data/monologue.db \
    MONOLOGUE_PORT=4817
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Everything the app stores lives under /data; mount a volume there. Owned by the unprivileged user.
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 4817
USER node
CMD ["node", "dist/server.js"]
