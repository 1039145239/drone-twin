FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY server/package.json server/package-lock.json ./server/
RUN npm ci --prefix server --omit=dev
COPY server ./server
COPY db ./db
COPY scripts ./scripts
COPY shared ./shared
COPY src ./src
COPY data ./data
COPY --from=build /app/dist ./dist
# Vite copies public into dist. Keep serving the historical /public URL prefix.
RUN ln -s dist public
USER node
EXPOSE 5180
CMD ["node", "server/index.js"]
