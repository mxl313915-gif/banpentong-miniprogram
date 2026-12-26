# 钣喷通后端生产镜像（构建上下文为仓库根目录：docker build -f deploy/Dockerfile .）
FROM node:20-alpine AS deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
# 仅安装生产依赖，不打入 embedded-postgres
RUN npm ci --omit=dev

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# 创建非 root 运行用户
RUN addgroup -S bpt && adduser -S bpt -G bpt

COPY --from=deps /app/backend/node_modules /app/backend/node_modules
COPY backend/package.json /app/backend/package.json
COPY backend/src /app/backend/src
COPY backend/scripts /app/backend/scripts
COPY db/migrations /app/db/migrations
COPY docs/api/openapi.yaml /app/docs/api/openapi.yaml
COPY miniprogram/app.js /app/miniprogram/app.js

RUN chown -R bpt:bpt /app
USER bpt
WORKDIR /app/backend

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
