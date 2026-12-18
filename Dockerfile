# Imagem do Truco Meu Galo para a VPS (Node 22 + pnpm). O build gera dist/index.js (servidor), dist/public (site)
# e dist/scripts (comandos de operação: criar esquema/usuário do banco, importar os dados, migrar os arquivos da Manus
# e limpar uma vez as contas de teste).
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build \
 && pnpm exec esbuild scripts/vps-banco.ts scripts/migrar-arquivos-manus.ts scripts/importar-dados-manus.ts scripts/limpar-contas-teste.ts --platform=node --packages=external --bundle --format=esm --outdir=dist/scripts --out-extension:.js=.mjs

FROM node:22-bookworm-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
# Instala TUDO, inclusive devDependencies, ANTES de definir NODE_ENV=production: o servidor empacotado importa
# pacotes externos (ex.: vite, usado por server/_core/vite.ts) e `drizzle-kit` é preciso para criar o esquema.
RUN pnpm install --frozen-lockfile && pnpm store prune
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY drizzle.config.ts ./
COPY drizzle ./drizzle
COPY shared ./shared
# Pasta dos arquivos enviados (certificados, patrocinadores), dona do usuário node para o volume herdar.
RUN mkdir -p /dados/arquivos && chown -R node:node /dados
USER node
EXPOSE 38501
CMD ["node", "dist/index.js"]
