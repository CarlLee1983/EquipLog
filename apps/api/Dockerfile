FROM oven/bun:1.4-alpine
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile --filter @equiplog/api
COPY apps/api apps/api
WORKDIR /app/apps/api
EXPOSE 3000
# 啟動時先套用 migration（擁有者連線），再以 app 角色啟動伺服器。
CMD ["sh", "-c", "bun src/db/migrate-cli.ts && bun src/server.ts"]
