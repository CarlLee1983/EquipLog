FROM oven/bun:1.4-alpine
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile --filter @equiplog/web
COPY apps/web apps/web
WORKDIR /app/apps/web
EXPOSE 5173
# 容器內要綁 0.0.0.0，埠由 compose 只對外開 127.0.0.1。
CMD ["bun", "run", "dev", "--host", "0.0.0.0"]
