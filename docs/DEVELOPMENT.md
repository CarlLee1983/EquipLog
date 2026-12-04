# 開發約定（骨架 #15 建立）

## 目錄結構

```
compose.yaml                 postgres、minio、api、web（埠只綁 127.0.0.1）
package.json                 bun workspaces：apps/*；根目錄指令見下方
apps/api/                    Bun + Hono
  migrations/                SQL migration（命名規則見下）
  src/app.ts                 createApp(deps)：掛載各模組路由（只加行、不重排）
  src/server.ts              Bun.serve 進入點
  src/config.ts              環境變數 → AppConfig（開發預設值對應 compose）
  src/clock.ts               Clock 介面與 systemClock
  src/db/client.ts           createSql、Tx、isUniqueViolation
  src/db/tenant.ts           withProvider：交易內設定目前維保商（RLS）
  src/db/migrate.ts          migration 執行器；migrate-cli.ts 是指令入口
  src/cli/admin.ts           管理指令（create-provider、generate-maintenance）
  src/modules/<模組>/        領域模組：routes.ts、service.ts、repository.ts、*.test.ts
  test/setup.ts              bun test preload：建立本 worktree 的測試資料庫並套用 migration
  test/support/              測試輔助（harness、clock、env）
  test/db/                   跨模組的資料庫層測試（RLS、migration）
apps/web/                    Vue 3 + Vite（src/views、src/router.ts、src/api.ts、src/session.ts）
apps/e2e/                    Playwright 端對端測試（自己的資料庫與埠，見下方「端對端測試」）
```

## 新增一個領域模組

1. 建 `apps/api/src/modules/<模組>/`，放 `repository.ts`（SQL）、`service.ts`（規則）、`routes.ts`（Hono）、`<模組>.test.ts`。模組之間只 import 對方的 service，不碰對方的 repository。
2. repository 的函式接收 `tx: Tx`（由 `withProvider` 提供），不自己拿連線池；`routes.ts` 匯出 `xxxRoutes(deps)`，需要登入的路由用 `requireAuth(deps)`，之後 `c.get('auth')` 有 `providerId`、`account`（含 roles）、`provider`。
3. 在 `src/app.ts` 加一行 `app.route('/api/<模組>', xxxRoutes(...))`（只加行，不重排既有行）。
4. 需要資料表就加 migration（下一節）。時間一律從注入的 `Clock` 取，不用 `new Date()` 與 SQL 的 `now()`。
5. 角色常數在 `modules/auth/roles.ts`（owner、counter、technician、reconciler）；accounts.roles 的 CHECK 與其一致，要新增角色時兩邊同改。

## Migration 檔名規則

`apps/api/migrations/t<票號3碼>_<序號2碼>_<描述>.sql`，例如 `t015_01_core.sql`、`t016_01_accounts_invite.sql`。

- 票號就是你的 GitHub issue 編號，並行的票不會撞號；同一張票有多個檔案時序號從 01 遞增。
- 描述只用小寫英數與底線。測試 `test/db/migrations.test.ts` 會檢查格式與「票號＋序號」不重複。
- 執行器依檔名排序，套用所有「尚未記錄在 schema_migrations」的檔案，所以合併順序不同也不會漏跑。表之間的外鍵只指向「票號較小或同票」的表；若真的需要指向票號較大的票，先回報主代理。
- 已套用的檔案不得修改；要改就加新檔。

## 新增有 RLS 的表

在 migration 內：

```sql
CREATE TABLE visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  -- ...其他欄位；時間欄位 NOT NULL、由程式以 Clock 寫入
  created_at timestamptz NOT NULL
);
SELECT app_enable_provider_rls('visits');   -- 啟用 RLS、建立隔離 policy、授權 app 角色 CRUD
```

- 每張屬於維保商的表都要有 `provider_id uuid NOT NULL REFERENCES providers(id)` 並呼叫 `app_enable_provider_rls`；`test/db/rls.test.ts` 的防呆測試會掃描所有有 provider_id 欄位的表，沒啟用 RLS 就失敗。
- 程式端一律透過 `withProvider(sql, providerId, async (tx) => ...)` 讀寫，查詢**不要**加 `WHERE provider_id = ...` 當隔離手段（寫入時要填 provider_id，WITH CHECK 會擋填錯的）。
- app 連線角色是 `equiplog_app`：非擁有者、非 BYPASSRLS、無 DDL 權限。登入前不知道維保商的查詢，只能走 `SECURITY DEFINER` 函式（目前只有 `app_find_login_account`、`app_resolve_session`、`app_find_invitation`），新增這類函式要有明確理由。
- 外部身分（unique email 等）若需要全系統唯一，用表上的 UNIQUE 約束，不要靠跨維保商查詢。

## 權限檢查與操作紀錄

- 路由需要角色時：`app.get('/', requireAuth(deps), requireRole('counter'), handler)`；帳號沒有任一允許的角色回 403 `forbidden`。**負責人通過所有 `requireRole`**（GLOSSARY「負責人」擁有全部權限），所以不必列出；`requireRole()` 不帶角色即負責人專用。純函式版本是 `auth/roles.ts` 的 `hasAnyRole`。
- 敏感動作（金額、授權、簽收後內容、合約、帳號）在**同一個 `withProvider` 交易內**呼叫 `audit/service.ts` 的 `recordOperation(tx, clock, { providerId, actorAccountId, action, targetType, targetId, before, after })`；變更回滾紀錄也回滾。`action` 用 `<領域>.<動作>`（如 `account.roles_changed`），`before`/`after` 是物件或 null。
- `operation_log` 只增不刪：app 角色沒有 UPDATE/DELETE 權限，trigger 連擁有者也擋；API 只有 `GET /api/operation-log`（負責人）。不要為了「更正」去改它，要更正就再寫一筆。
- 停用的帳號（`accounts.disabled_at` 有值）不能登入、既有 session 立即失效；新增查 accounts 的 SECURITY DEFINER 函式時要一併排除。

## 測試輔助

```ts
import { createHarness, type Harness } from '../../../test/support/harness';

let h: Harness;
beforeEach(async () => { h = await createHarness(); });   // 清空所有資料表、建立新 app 與新時鐘

const a = await h.createProvider('A 冷凍');              // { provider, owner }（owner 已有密碼、角色 owner）
const b = await h.createProvider('B 冷凍');
const counter = await h.createAccount(a.provider, { roles: ['counter'] });
const client = await h.signIn(counter);                  // 走真實登入，之後的請求自動帶 cookie
const res = await client.get('/api/auth/me');            // client.post(path, body) / client.request(method, path, body)
h.anonymous().get('/api/...');                           // 無身分請求
h.clock.advance(60_000);                                 // 注入的時鐘：set(date) / advance(ms) / now()
h.admin`SELECT ...`;                                     // 擁有者連線（繞過 RLS）：建資料、查驗
h.sql;                                                   // app 角色連線（受 RLS），配 withProvider 測 RLS
```

- 測試在程式內呼叫 `app.request`，不開 port；接真 PostgreSQL（含 RLS）。MinIO 若測試需要，連 `127.0.0.1:59000`（帳密見 compose.yaml 預設）。
- 驗證 RLS 時：用 `withProvider(h.sql, a.provider.id, (tx) => ...)`，在 callback 內對 tx 下不加篩選的 SELECT，斷言看不到 B 的列。
- 同一個 worktree 不要同時跑兩個 `bun test`（共用同一個測試資料庫，會互相清資料）。

## 測試用 Postgres / MinIO 與每個 worktree 的資料庫

```sh
docker compose up -d --wait postgres minio     # 冪等；所有 worktree 共用同一組容器（compose project 名稱固定為 equiplog）
```

- **只起 postgres 與 minio**。不要在 worktree 內跑 `docker compose up` 啟動 api/web（會佔用固定埠、互相覆蓋容器）；要驗證整套環境才用，驗完 `docker compose stop api web`。
- 埠：postgres 55432、minio 59000/59001、api 58080、web 55173，皆只綁 127.0.0.1。撞埠時設環境變數 `PG_PORT` 等（測試端同樣讀 `PG_PORT`，或用 `TEST_PG_PORT`）。
- 每個 worktree 的測試資料庫名稱由 worktree 目錄名與路徑雜湊決定（`equiplog_test_<目錄名>_<8碼雜湊>`，見 `test/support/env.ts`），`bun test` 啟動時由 `test/setup.ts` 自動建立並套用 migration，不需手動準備。可用 `TEST_DB_NAME` 覆寫。
- 清理：`docker compose exec postgres psql -U equiplog -d postgres -c 'DROP DATABASE "<名稱>"'`。

## 指令

| 目的 | 指令（在 repo 根目錄） |
| --- | --- |
| 全部測試 | `bun run test` |
| 單一檔案 | `cd apps/api && bun test src/modules/auth/auth.test.ts` |
| 型別檢查（api + web） | `bun run typecheck` |
| 測試＋型別檢查 | `bun run check` |
| 套用 migration 到開發庫 | `bun run migrate` |
| 管理指令 | `bun run admin create-provider --name ... --owner-email ... --owner-name ...`（密碼用 `OWNER_PASSWORD`）；`bun run admin generate-maintenance`（每日定保產生，排程每天跑） |
| web 開發伺服器 | `bun run --cwd apps/web dev` |
| web 建置 | `bun run --cwd apps/web build` |
| 端對端測試（Playwright） | `bun run e2e`（需要 postgres、minio 容器已起） |

### 改哪裡跑什麼

| 改動 | 跑 |
| --- | --- |
| `apps/api/migrations`、`src/db` | `bun run test`（尤其 `test/db/rls.test.ts`、`test/db/migrations.test.ts`） |
| `modules/auth`、`modules/providers` | `bun run test`（`auth.test.ts`、`roles.test.ts`、`providers.test.ts`） |
| `modules/accounts`、`modules/audit` | `bun run test`（`accounts.test.ts`、`audit.test.ts`，另跑 `test/db/migrations.test.ts`） |
| `modules/files`、`modules/equipment`、`src/storage` | 兩個模組的 `*.test.ts`（需要 MinIO：`docker compose up -d --wait postgres minio`），再跑全部 |
| `modules/work-orders`、`modules/search`、`apps/web/src/views/IntakeView.vue` 與接單相關的 views | `work-orders.test.ts`、`search.test.ts`，再跑全部；改接單畫面另跑 `bun run e2e`（`intake.spec.ts`） |
| `apps/e2e` | `bun run e2e`、`bun run --cwd apps/e2e typecheck` |
| `modules/visits`、`migrations/t020_*`、`apps/web/src/views/TechView.vue` | `visits.test.ts`、`resend.test.ts`（需要 MinIO），再跑全部；動到 `modules/work-orders` 的指派或設備 POST 權限也要跑 `work-orders.test.ts`、`equipment.test.ts` |
| `apps/web/src/offline`、`apps/web/vite.config.ts`（PWA）、`TechView.vue`、`HomeView.vue` 的登出 | `bun run e2e`（`offline.spec.ts`），再依 `docs/manual-checks/offline-ios.md` 在 iOS 實機驗收 |
| `modules/contracts`、`migrations/t024_*` | `contracts.test.ts`（需要 btree_gist：標準 Postgres 映像已含），再跑全部 |
| `modules/maintenance`、`migrations/t029_*`、`migrations/t030_*` | `maintenance.test.ts`、`tasks.test.ts`（填照片結果用到 MinIO），再跑全部；動到 `work-orders` 的建立或 `equipment/relocation.ts` 也要跑 `work-orders.test.ts`、`relocation.test.ts` |
| `modules/price-list`、`modules/quotes`、`migrations/t023_*`、`apps/web/src/views/QuoteView.vue` | `price-list.test.ts`、`quotes.test.ts`（授權憑證用到 MinIO），再跑全部；動到 `work-orders/service.ts` 的 `lockOpenWorkOrder` 或聯絡人解析也要跑 `work-orders.test.ts` |

| `modules/service-sheets`、`modules/work-orders/lifecycle.ts`、`migrations/t021_*`、`assets/fonts` | `service-sheets.test.ts`、`lifecycle.test.ts`（需要 MinIO），再跑全部；動到 `modules/visits` 的寫入也要跑 `visits.test.ts` |
| `modules/billing`、`modules/service-sheets/charges.ts`、`migrations/t026_*`、`migrations/t027_*`、`apps/web/src/views/BillingView.vue`、`src/pdf` | `billing.test.ts`、`post-completion.test.ts`、`period.test.ts`、`charges.test.ts`、`service-sheets.test.ts`（需要 MinIO），再跑全部；動到 `work-orders/lifecycle.ts` 的完工／取消也要跑 `lifecycle.test.ts`；動到 `lockCorrectableWorkOrder`、用料更正（`modules/visits`）或授權也要跑 `visits.test.ts`、`quotes.test.ts` |
| `modules/billing/rework*.ts`、`modules/providers/settings.ts`、`migrations/t028_*`、`apps/web/src/views/ReworkView.vue` | `rework.test.ts`、`providers.test.ts`、`billing.test.ts`（需要 MinIO），再跑全部；動到 `billing/details.ts` 的重新產生或 `statements.ts` 的排除條件也要跑 `rework.test.ts` |
| 新領域模組 | 該模組的 `*.test.ts`（bun test 自動發現 `src` 與 `test` 下所有 `*.test.ts`），再跑全部 |
| `apps/web` | `bun run typecheck` 與 `bun run --cwd apps/web build` |
| `compose.yaml`、Dockerfile | 照 README 完整啟動一次並登入驗證 |

## 檔案與簽名網址（#18）

- 檔案走 `modules/files`：`PUT /api/files/:id`（id 由呼叫端產生，同 id 同內容重送冪等）、`GET /api/files/:id/url`（權限檢查後簽發 5 分鐘有效的簽名網址）。其他模組要引用檔案（照片、憑證、PDF）時存檔案 id，驗證存在用 `files/service.ts` 的 `findFile(tx, id)`，不要自己拼物件路徑。
- 物件路徑 `<維保商 id>/files/<檔案 id>`；儲存桶不開放匿名讀取。簽名涵蓋主機名，所以簽名用 `S3_PUBLIC_ENDPOINT`（瀏覽器連得到的位址），上傳用 `S3_ENDPOINT`（容器內位址）；沒設 `S3_PUBLIC_ENDPOINT` 時兩者相同。
- 測試用 `client.upload('PUT', path, bytes, contentType)` 送原始位元組；測試連 `127.0.0.1:59000` 的 `equiplog` 桶（`test/support/env.ts` 的 `testS3`）。

## 工單與接單搜尋（#19）

- 工單 `modules/work-orders`（表 work_orders、work_order_calls、work_order_equipment、work_order_assignments）。建立時存據點、客戶、報修人、現場聯絡人的**快照**，之後據點改址／改客戶、聯絡人異動都不影響舊工單；客戶快照為 NULL 即「客戶待確認」。狀態與類型代碼在 `work-orders/status.ts`，migration 的 CHECK 與其一致（有測試對照）。完工、取消、到場等狀態轉換是後續的票，要用 `completed_at`（完工時間，回修提示與月結歸期都讀它）。
- 搜尋 `modules/search`：`GET /api/search?q=清水 冰箱`。比對規則在資料庫的 `app_search_normalize`、`app_equipment_matches`（t019_02）；搜尋是跨據點、聯絡人、設備的讀取模型，所以 search 的 repository 直接讀那幾張表，其他模組不要照做。
- 回修提示的天數讀 `providers.rework_window_days`（預設 90；負責人用 `PUT /api/providers/settings` 改，只開放這一個欄位給 app 角色，見 `migrations/t028_02_*`），邊界以注入的時鐘計算：完工時間在「現在 − N 天」（含）之後就提示。
- 其他模組要在搜尋或履歷中讀工單，用 `work-orders/service.ts` 匯出的 `findOpenWorkOrders`、`findLatestWorkOrders`、`findReworkHints`（接收 tx，同 `findFile`）。

## 端對端測試（Playwright，#19）

- `bun run e2e`（在 repo 根目錄；等同 `cd apps/e2e && bun run test`）。`playwright.config.ts` 會先 `bun seed.ts` 重建本 worktree 專用的資料庫 `equiplog_e2e_<目錄名>_<雜湊>` 並灌入「好食堂清水店」情境，再啟動只聽 127.0.0.1 的 API（`api-server.ts`）與 web（先 `vite build` 再 `vite preview`，Service Worker 只在建置版才會預先快取外殼）；埠由路徑雜湊決定（40000–49999），可用 `E2E_API_PORT`、`E2E_WEB_PORT` 覆寫。
- 瀏覽器用 Playwright 內建的 chromium（`bunx playwright install chromium`）；`bun run test` 不會跑 e2e。
- 離線測試用 `context.setOffline`，並以 `page.route` 讓伺服器處理完請求後丟掉回應，模擬重送；`offline.spec.ts` 每個案例自己用 API 開一張工單，不依賴編號。

## 技師離線草稿與重送（#22）

- 技師頁是 PWA（`vite-plugin-pwa`，prompt 模式：新版只提示，確認才重載）。`/api` 不進導覽回退（`navigateFallbackDenylist`）。
- 草稿與待傳照片在 IndexedDB（`src/offline/store.ts`，用 `idb`）：一份草稿是依序送出的步驟，每個步驟有自己的請求識別碼。重送在 App 啟動、回到前景、`online` 事件與「立即重送」時進行（`offline/sync.ts`），以請求成敗判定連線，不看 `navigator.onLine`。
- 伺服器端：到場、檢查、用料的 POST 可帶 `clientRequestId`（UUID）。同一記錄者同一識別碼只會有一筆，重送回 200 與原結果（第一次 201），即使工單之後已結案；識別碼拿去對別的工單／到場回 409 `request_reused`。工時（PUT 覆寫）與修改到場時段本來就冪等。照片先以檔案 ID 冪等上傳（`PUT /api/files/:id`），再建檢查紀錄引用它。
- 登出（需要連線）會清 IndexedDB、Cache Storage、Service Worker 註冊與 Web Storage；有未送達草稿時先停下來確認。
## 合約與涵蓋（#24）

- 模組 `modules/contracts`，路由 `/api/contracts`：建立、修改、續約（`POST /:id/renew`）限負責人；讀取與涵蓋查詢（`GET /coverage?equipmentId=&date=`）開放櫃檯、對帳人員（負責人通過所有 `requireRole`），技師 403。
- 設備清單內的設備必須目前在該客戶的據點；「某設備在某日適用哪份合約」在自己的交易內用 `contracts/service.ts` 的 `coverageOn(tx, equipmentId, 'YYYY-MM-DD')`（回合約與工資／料件／到場費涵蓋，沒有回 null）。
- 同一台設備有效期間不重疊由 `contract_equipment` 的排除約束保證（`coverage` 是合約起訖日與換客戶日交集後的 daterange，由程式維護）；約束為 DEFERRABLE，交易內寫完先查重疊回報設備，並行衝突在 COMMIT 由資料庫擋下，兩者都回 409 `equipment_overlap`。
- **設備換到其他客戶（搬店，#25）必須在同一個交易內呼叫 `endCoverageOnMove(tx, clock, actor, { equipmentId, newCustomerId, movedOn })`**：該日起（含）不再涵蓋、之前不變，並寫操作紀錄；新據點客戶待確認時 `newCustomerId` 為 null；搬到同一客戶的其他據點不受影響。

## 設備搬店與合併（#25）

- `modules/equipment/relocation.ts`：`POST /api/equipment/:id/move {siteId}`（櫃檯）結束舊據點的期間、開始新據點的期間（表 `equipment_locations`，migration t025_01；`GET /api/equipment/:id/locations` 讀歷程），店內位置清空、別名保留，並在同一個交易內呼叫 `endCoverageOnMove`（搬移日＝台北時間今天）。設備建立時（`createEquipment`）一併寫第一段期間，每台設備至多一段未結束的期間（部分唯一索引）。
- `POST /api/equipment/:id/merge {duplicateId}`（櫃檯）：保留網址上的設備，把被合併設備的工單關聯、檢查／用料／工時、合約成員、保養排程與定保任務改指向它，再刪除被合併的設備與它的位置歷程；寫 `equipment.merged` 操作紀錄（前後內容與移動筆數）。各表的改指向函式由各自的模組匯出（`reassignWorkOrderEquipment`、`reassignVisitEquipment`、`reassignContractEquipment`、`reassignScheduleEquipment`、`reassignTaskEquipment`）；**新資料表若有外鍵指向 `equipment`，要補上改指向，並更新 `relocation.test.ts` 的外鍵清單測試**。
- 合併的衝突：同一張工單／同一份合約／同一個排程兩台都在時只留保留的那台；同一次到場同一位技師兩台都記過工時時相加（超過單列 24 小時 409 `merge_labor_overflow`）；保留設備因此與別份合約涵蓋期間重疊 409 `merge_coverage_conflict`。兩筆互相合併時依 id 順序鎖列，不會死結。

## 保養範本與排程（#29）

- 模組 `modules/maintenance`，路由 `/api/maintenance`（`/templates`、`/schedules`），讀寫都限負責人。範本修改（`PATCH /templates/:id`，name、items 可只帶一個）新增一個版本，版本表只增不刪；內容沒有實際變更不新增版本。項目類型 `check`／`number`（必有 `unit`、`min`、`max`）／`text`／`photo`，皆有 `required`。
- 排程存 `template_id`（不綁版本，定保工單建立時才取當下的目前版本：`maintenance/repository.ts` 的 `findCurrentVersion`）。建立排程時鎖住合約列，檢查期間落在合約內（409 `period_outside_contract`）、設備都在該合約內且涵蓋整段排程期間（409 `equipment_not_in_contract`，body 帶 `equipmentIds`）。
- 到期日是純函式 `maintenance/due-dates.ts` 的 `dueDates`：起始日 + k × 週期，每個都從起始日算，當月沒有該日取月底；`GET /schedules/:id/due-dates` 預設從台北時間的今天（含）列到排程結束日，可帶 `from`、`to`。

## 定保每日產生與巡檢（#30）

- 每日產生作業 `maintenance/generation.ts` 的 `generateMaintenanceTasks(deps, providerId)`：範圍＝台北時間今天（含）到今天＋N 天（含），N 是 `providers.maintenance_horizon_days`（預設 14，目前只能用擁有者連線改，同 `rework_window_days`）。對每個（排程、設備、到期日）：任務唯一鍵 `(schedule_id, equipment_id, due_on)` 已存在就略過（任務列永遠留著，所以**被取消的定保工單不會被重新產生**）；設備在到期日不在**排程所屬合約**涵蓋內也略過（`skippedUncovered`）。同據點同到期日合併成一張 `preventive` 工單（待派工、約定時段＝到期日當天，所以技師的「今日指派」從到期日起才出現）；同一天稍後才新增的排程，併進同據點同到期日「還沒到場」的定保工單。任務複製建立當下的範本版本（名稱、項目），之後範本修改不影響。整個作業是一個交易，用 `pg_advisory_xact_lock` 以維保商為單位排隊，重跑與並行都不會多出任務。
- 觸發：`POST /api/maintenance/generation`（負責人，只動自己的維保商）；定時作業用 `bun run admin generate-maintenance`（走擁有者連線列出所有維保商，逐一以 app 連線執行；某家失敗只影響它自己、結束碼 1）。**每天排程執行一次**（cron 或 compose 的排程容器），部署方式尚未決定。產生作業不寫操作紀錄（系統動作沒有操作者；`operation_log.actor_account_id` 必填）。
- 任務與檢查：`GET /api/maintenance-tasks?workOrderId=`（權限同工單：看全部的角色、被指派的技師）回任務、複製的項目與各項結果、`abnormal`、`warning`；`PUT /api/maintenance-tasks/:id/results` body `{results:[{index, value}]}`（技師角色且須被指派、工單未結；同一項重記即覆寫；整批通過驗證才寫入）。value 依項目類型：check 布林、number 數字、text 非空字串、photo 已上傳的檔案 id 陣列。**數值超出 `[min, max]`（含邊界內為正常）寫入時就標 `abnormal`**，用任務複製的項目範圍。必填項目目前**不**阻擋完工，也不納入服務單快照。
- 警示：`GET /api/maintenance-tasks/warnings`（櫃檯、負責人）列出「還沒到場（待派工／已派工）的定保工單上，設備在到期日已不在排程合約內」的任務；任務檢視的 `warning` 同規則。取消工單由櫃檯決定（既有 `/cancel`），取消或開始到場後警示消失。
- 異常開急修：`POST /api/maintenance-tasks/:id/emergency-work-order`（櫃檯、負責人，body 可帶 `reportedText`，省略則列出異常項目與範圍）建 `emergency` 待派工工單，帶設備目前的據點，**`work_orders.source_work_order_id` 記來源工單**（API 的 `sourceWorkOrderId`）。每個任務最多一張（409 `follow_up_exists`，body 帶 `workOrderId`；沒有異常結果 409 `no_abnormal_result`），鎖來源工單排隊；寫操作紀錄 `work_order.created`。來源工單已結束也能開。
- 系統自己產生的工單用 `work-orders/service.ts` 的 `createUnassignedWorkOrderInTx(tx, clock, providerId, input)`（交易內、待派工、據點與客戶取交易內目前的內容）。
- 合併設備（#25）：`reassignTaskEquipment` 把任務改指向保留的設備；保留的設備在同排程同到期日已有任務時捨棄被合併的那筆（連同結果），`equipment.merged` 的 `moved` 帶 `maintenanceTasks`、`maintenanceTasksDropped`。
- Web：負責人 `/maintenance` 的「立即產生」、櫃檯 `/work-orders` 的定保警示與「定保檢查」（唯讀、可從異常開急修）、技師 `/tech` 的「定保檢查」（`MaintenanceTasksPanel.vue`，**需要連線，未接離線草稿**）。

## 價目表、報價與授權（#23）

- 模組 `modules/price-list`（`/api/price-list`：料件 part、工資 labor、到場費 visit_fee；讀取櫃檯／對帳人員／負責人，新增、修改、刪除只有負責人，到場費不能設保固天數）與 `modules/quotes`（掛在 `/api/work-orders/:id/…`）。價目表只是預設值：報價項目存名稱、數量、單價快照，價目表之後改價或刪除不影響既有報價（`quote_lines.price_list_item_id` 不設外鍵）。
- 報價：`PUT /:id/quote` body `{ baseVersion, lines }`（櫃檯含負責人）；第一次建立 `baseVersion` 為 null，之後必須等於目前版本，否則 409 `version_conflict`（body 帶 `currentVersion`）。每次存檔新增一個版本，版本與項目只增不刪；內容與目前版本相同不新增版本。項目可帶 `priceListItemId`（類型、名稱、單位、單價以價目表為預設，可覆寫名稱、單位、單價）或手填 `kind`（含 `other`）、`name`、`unitPrice`。寫入時鎖住工單列（`work-orders/service.ts` 的 `lockOpenWorkOrder`），同一張工單的報價與授權寫入排隊；已完工或取消的工單回 409 `work_order_closed`。
- 讀取：`GET /:id/quote[?version=n]`（櫃檯、對帳人員、負責人、被指派的技師）、`GET /:id/quote/print`（A4 HTML，櫃檯／對帳人員／負責人）、`GET /:id/authorizers`（據點與其客戶的聯絡人，授權人候選）。項目回 `authorization`：`approved`／`declined`／`unauthorized`（沒有任何授權記錄＝未授權）。
- 授權：`POST /:id/quote/authorizations`，綁「報價版本 × 項目」（`lineId` 決定版本；新版本的項目不繼承舊版本的授權）。授權人 `{contactId}` 或手打 `{name, phone, role}`，存快照；`method` 為 phone／line／on_site_signature／written；`evidenceFileId` 為已上傳的檔案。同一項目可再記，以最後一筆為準。只有技師角色的帳號只能記 `on_site_signature`（403 `method_not_allowed`）且須被指派到該工單（403 `not_assigned`）。
- 操作紀錄 action：`price_list_item.created／updated／deleted`、`quote.version_created`、`quote.authorization_recorded`。

## 服務單與工單狀態（#21）

- 模組 `modules/service-sheets`（表 service_sheet_versions）：版本內容是凍結的 JSON 快照（據點／客戶快照、報修、所有到場的檢查／用料／工時、凍結當下的報價與收費項目，結構見 `snapshot.ts`、`charges.ts`；再擴充內容時把 `schemaVersion` 加一，目前是 2）。`POST /api/work-orders/:id/service-sheets`（被指派的技師）建第一版或刷新未簽收版本；`POST /api/service-sheets/:id/sign` 帶看到的 `contentHash` 與簽收人，凍結 PDF 後一次寫入；`GET /api/service-sheets/:id/pdf` 補印（已簽收的回簽收當時存的檔案，未簽收的即時印出）。
- 已簽收的版本不可變（資料庫 trigger 擋 UPDATE／DELETE）。到場內容（visits 模組的五個寫入）修改後，只要工單已有版本，就在同一交易呼叫 `service-sheets/service.ts` 的 `refreshAfterEdit`：最新版未簽收就就地更新，已簽收就開下一版並寫操作紀錄 `service_sheet.revised_after_signing`。**新增任何會改變到場內容的寫入，也要呼叫它。**
- PDF 用 pdf-lib 與內嵌的 Noto Sans TC（`apps/api/assets/fonts`，SIL OFL）；測試用 `unpdf` 取出文字。
- 工單狀態轉換在 `work-orders/lifecycle.ts`：暫停（`POST /:id/hold`，處理中才行，帶原因、責任人、追蹤日）、恢復（`/resume`，或新增到場即視同恢復）、完工（`/complete`，最後服務單須已簽收，否則要帶 `unsignedReason`）、取消（`/cancel`，必填原因，到場後仍可）。待料／待回訪清單 `GET /api/work-orders/holds`。Web：`/work-orders`（櫃檯）、技師頁 `/tech` 的服務單面板。

## 部署與環境備註

- MinIO 官方映像已不再發布到 Docker Hub / quay.io，compose 使用 `bitnamilegacy/minio:2025.5.24`（內建 mc，`MINIO_DEFAULT_BUCKETS` 啟動即建桶 `equiplog`）。換映像時只改 compose.yaml。
- 開發用密碼只是 compose 與 `src/config.ts` 的本機預設；`NODE_ENV=production` 時缺少資料庫環境變數會直接啟動失敗。

## 計費明細與月結單（#26）

- 模組 `modules/billing`（掛在 `/api/billing`，全部限對帳人員與負責人）；表 billing_details、statements（migration t026_01）。計費明細在**完工或取消的同一個交易**由 `billing/details.ts` 的 `regenerateBillingDetails` 產生（work-orders 不認識 billing：`app.ts` 把它組成 `AfterClose` 傳給 `workOrderRoutes`，`lifecycle.ts` 結束工單時呼叫；月結單確認時 billing 把 `work_orders.billing_locked` 設為 true，work-orders 的完工後修正鎖只讀這個旗標），來源是工單**最後簽收的服務單版本**的快照（`charges`）；工單結束後才簽收（完工時記了未簽收理由、或取消後補簽）時由 `service-sheets/service.ts` 的簽收再呼叫一次。唯一鍵是工單＋來源紀錄（`source_kind`＋`source_id`），重跑以此覆蓋（少的刪、多的補、相同的更新）；已有列月結的明細時整張工單不再改動。
- 收費項目（`service-sheets/charges.ts` 的 `deriveCharges`，純函式）：用料依名稱對報價的料件項目、工時取報價第一個工資項目（單價每小時、每列四捨五入）、到場費每次到場一筆取報價第一個到場費項目、報價的「其他」項目照收；報價裡沒有對應項目的紀錄沒有價格、不列為收費項目；沒有任何到場（到場前取消）一筆都不產生。
- 涵蓋：依來源紀錄的到場日（台北日期）與設備查 `contracts/service.ts` 的 `coverageOn`，對應工資／料件／到場費三個開關；「其他」項目與沒有設備的到場費不涵蓋。涵蓋的列標準金額照列、應收 0。規格故事 48：涵蓋（應收 0）的項目不算未授權（`details.ts` 的 `isUnauthorized`）。
- 歸戶與歸期：客戶取工單建立時的快照，客戶待確認的工單看據點目前的客戶（之後補上客戶就進得了月結）；期別由完工日（取消日）與客戶結帳日（`period.ts`，31 = 月底）決定。月結單草稿 `POST /api/billing/statements/draft {customerId, month}`（month 是結帳日落在的那個月，同客戶同期別只有一張、可重跑）；確認 `/confirm {contentHash}`（重算後內容須與看到的相同，否則 409 `statement_outdated`）凍結 PDF、各列變「已列月結」；`/post` 整張入帳。有未授權（含客戶不同意）收費項目、客戶待確認的工單整張排除，列在 `GET /api/billing/pending`。
- 授權之後才記的話：快照裡的授權狀態是凍結當下的，工單簽收後又記授權要重新凍結並簽收，計費明細才會反映；#27 起結束的工單在月結確認前可補記授權（見下一節）。
- PDF 共用寫字器在 `src/pdf/writer.ts`（服務單與月結單共用）。

## 疑似回修與回修判定（#28）

- 檔案放在 `modules/billing/rework*.ts`（表 rework_cases、billing_details.rework_waived，migration t028_01），因為判定的結果落在計費明細上、月結的排除條件也讀它；路由掛 `/api/rework`。標記 `PUT /api/rework/work-orders/:id {originalWorkOrderId}`（櫃檯，或被指派的技師；原工單須已完工、不能是自己；判定前可改連、判定後或明細已列月結後拒絕）；負責人專用：`GET /api/rework/pending`（待判定回修清單，含尚未完工的）、`GET /api/rework/work-orders/:id`（判定畫面：原工單的到場與用料、原工單計費明細的保固到期日、本工單計費明細）、`POST /api/rework/work-orders/:id/judgement {verdict: free|partial|regular, reason, waivedDetailIds?}`。
- 判定要在工單已完工或取消（計費明細產生）後做，結論存在 rework_cases（`waived_lines` 是計費明細唯一鍵的來源紀錄 `種類:來源識別碼`），並立刻落在本工單未列月結的明細上（`rework_waived`、應收 0）；`regenerateBillingDetails` 重新產生時照結論標記，所以完工後修正、補簽收都不會讓標記消失。明細已列月結後不能再判定（只剩調整明細）。
- 未判定的疑似回修整張工單不進月結草稿，列在 `GET /api/billing/pending`（reasons 含 `rework_pending`）。回修不收費的列不算未授權（`isUnauthorized`），部分收費時仍要收費的列照舊要授權。月結單上註記「不收費（回修保固）」。
- 保固到期日是產生計費明細當時存下的（`warranty_expires_on`，來自報價快照裡價目表的保固天數），之後改價目表不影響。
- 回修提示天數：`GET|PUT /api/providers/settings`（負責人，1–3650 天）；app 角色對 providers 只被授權更新 `rework_window_days` 這一欄（`migrations/t028_02_*`）。

## 完工後修正與調整明細（#27）

- **月結確認前的修正**（規格故事 50、58、62）：`work-orders/service.ts` 的 `lockCorrectableWorkOrder(tx, id, assignedTo?)` 鎖住工單，未結、或已結束但明細還沒有任何一列已列月結的都放行，否則 409 `billing_locked`；`quotes/service.ts` 的 `recordAuthorization`（補記授權）與 `visits/service.ts` 的 `correctPartQuantity`（`PATCH /api/visits/:id/parts/:partId {quantity}`，櫃檯與負責人）、`service-sheets/service.ts` 的 `waiveSignature` 共用它。報價本身（`reviseQuote`）結束後仍擋（`lockOpenWorkOrder`）。
- 更正用料走 `refreshAfterEdit`：最新版已簽收就開下一版未簽收的版本；工單已結束時 `refreshAfterEdit` 也會從目前最後可計費的版本重算計費明細。補記授權**不**自動開新版本（同 #26）：之後技師重新凍結＋簽收，或櫃檯 `POST /api/work-orders/:id/service-sheets/waive-signature {reason}` 對最新內容記未簽收理由。兩條路徑都呼叫 `regenerateBillingDetails`，以同一唯一鍵覆蓋（id 不變、不重複）。
- 「最後可計費的版本」＝版次最大、且已簽收或已記未簽收理由（`service_sheet_versions.unsigned_reason`，migration t027_01）；`service-sheets/repository.ts` 的 `latestBillableVersion`、`service-sheets/service.ts` 的 `lastBillableSheet`。簽收時清掉理由；版本內容再變動（`updateDraft`）也清掉，計費明細回到前一個可計費的版本。完工時記的未簽收理由仍在 `work_orders.unsigned_reason`，不產生明細；之後櫃檯可對最新內容 `waive-signature` 才產生。
- 月結確認（`billing/statements.ts` 的 `confirmStatement`）在重算雜湊前先鎖住該客戶所有未列月結明細所屬的工單（依 id 排序），與上述修正共用工單列鎖，所以修正還沒提交時確認會等它，算出的內容不會在雜湊與鎖定各列之間被改。
- **確認後的錯誤只能建調整明細**：表 `billing_adjustments`（migration t027_01，只增不刪、確認後由 trigger 擋改動，只剩 billed → posted）。`POST /api/billing/details/:id/adjustments {amount, reason}`（對帳人員與負責人）：原列須已列月結（否則 409 `detail_not_billed`），金額為非 0 整數（正或負），歸給原月結單的客戶，寫操作紀錄 `billing_adjustment.created`。`GET /api/billing/work-orders/:id/details` 另回 `adjustments`。
- 「下一期」的判定：調整收進「同客戶、原月結單期間迄日之後、最早的一張草稿」（`adjustments-repository.ts` 的 `eligibleAdjustments`）；草稿重跑或確認時重算，更早的草稿出現就轉過去，已確認的期別不再收。月結單上的調整是 `kind: 'adjustment'` 的一列（`adjustsDetailId` 連回原列、`note` 寫原列名稱、金額可為負），計入據點小計與合計、PDF 印「調整金額」。

### Code review 修正（整合分支 review-fixes）

- 計費：報價沒有對應項目的用料／工資／到場費（先做先記）以價目表標準價計價並固定「未授權」（價目表也沒有的用料與工資單價 0；到場費報價與價目表都沒有就不產生），整張工單排除在月結外並列入待處理清單；實際用量（同一報價項目對到的紀錄加總、到場費為次數）超過報價數量時該報價項目的整列未授權。快照 `schemaVersion` 3、`billing_details.quote_line_id` 可為 NULL（t031_01）。
- 據點改掛客戶（`equipment/relocation.ts` 的 `changeSite`，路由改呼叫它）時，據點上設備的舊合約涵蓋在同一交易於當天結束。合約修改（`changeContract`）後若有排程超出新期間或設備清單，整筆回復並回 409 `schedules_outside_contract`。
- 月結確認以 `lockCandidateWorkOrders` 鎖住重讀後的候選工單，與回修判定、完工後修正共用工單列鎖。
- 完工後（月結確認前）更正：用料 `PATCH /api/visits/:id/parts/:partId`、工時 `PATCH /api/visits/:id/labor`、檢查 `PATCH /api/visits/:id/inspections/:inspectionId`，櫃檯與負責人，操作紀錄 `visit_part|visit_labor|visit_inspection.corrected`。
- 技師讀設備履歷與在現場新增設備的範圍是「目前被指派、且工單未結」的據點。
- 模組相依由 `test/architecture.test.ts` 守住：不 import 別的模組的 repository、work-orders 不 import billing（work-orders 的 `billing_locked` 旗標由月結確認寫入，完工後的計費明細產生由 `app.ts` 組成 `AfterClose`）。routes 共用的 `readJson`、`actorOf` 在 `src/http.ts`，web 的 `ok` 在 `api.ts`。
