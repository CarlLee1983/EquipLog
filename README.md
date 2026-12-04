# EquipLog（巡機簿）

替多家餐飲門市維修商用冷凍冷藏設備的承包商設計的維保系統：接單、外勤到場、報價授權與月結。

用語見 [GLOSSARY.md](GLOSSARY.md)，架構決策見 [docs/adr/](docs/adr/)。規劃地圖在本 repo 的 issue（label `wayfinder:map`）。

## 技術棧

Bun + Hono + PostgreSQL（RLS 隔離維保商資料，ADR 0001）、Vue 3 + Vite、MinIO（S3 相容儲存）、Docker Compose。monorepo：`apps/api`、`apps/web`。

## 啟動

需要 Docker 與 [Bun](https://bun.sh)。

```sh
bun install
docker compose up -d --build        # postgres、minio、api（啟動時自動套用 migration）、web
```

預設埠（只綁 127.0.0.1，刻意避開常用埠；撞埠時複製 `.env.example` 為 `.env` 修改）：

| 服務 | 位址 |
| --- | --- |
| web | http://127.0.0.1:55173 |
| api | http://127.0.0.1:58080 |
| postgres | 127.0.0.1:55432 |
| minio（S3 / 主控台） | 127.0.0.1:59000 / 59001 |

用管理指令開通第一家維保商與負責人，之後即可在 web 登入：

```sh
docker compose exec -e OWNER_PASSWORD='至少十個字元的密碼' api \
  bun src/cli/admin.ts create-provider --name '冷鮮維保' --owner-email boss@example.test --owner-name '王老闆'
```

不給 `OWNER_PASSWORD` 會產生隨機初始密碼並印出一次。

## 開發與測試

```sh
docker compose up -d --wait postgres minio   # 只起測試需要的服務
bun run test                                 # API 測試（接真 PostgreSQL，含 RLS）
bun run typecheck                            # api + web 型別檢查
bun run check                                # 以上兩者
```

目錄結構、新增領域模組、migration 命名與 RLS 範式、測試輔助用法見 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
