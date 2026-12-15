# Imagem do Truco Meu Galo para a VPS (Node 22 + pnpm). O build gera dist/index.js (servidor) e dist/public (site).
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
# drizzle-kit (devDependency) fica na imagem para criar o esquema do banco por um comando à parte (deploy/vps/README.md).
RUN pnpm install --frozen-lockfile && pnpm store prune
COPY --from=build /app/dist ./dist
COPY drizzle.config.ts ./
COPY drizzle ./drizzle
COPY shared ./shared
# Pasta dos arquivos enviados (certificados, patrocinadores), dona do usuário node para o volume herdar.
RUN mkdir -p /dados/arquivos && chown -R node:node /dados
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
