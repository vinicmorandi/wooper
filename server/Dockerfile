# Multi-stage: as deps de produção resolvem numa camada só, cacheada pelo
# package-lock; o estágio final não carrega npm cache nem build tooling.
FROM node:20-alpine AS deps

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

FROM node:20-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3001

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .

# Não roda como root: o processo só precisa ler o próprio código.
USER node

EXPOSE 3001

# Mesmo endpoint que o ALB usa; sem shell externo, só o node da imagem.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz',(r)=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

# node como PID 1 recebe o SIGTERM do ECS direto. Com `npm start` o sinal
# morria no npm e todo deploy virava SIGKILL, derrubando os WebSockets.
CMD ["node", "index.js"]
