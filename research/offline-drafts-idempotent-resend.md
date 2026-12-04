# 離線草稿暫存與以同一識別碼冪等重送：Vue 3 PWA 的成熟做法

- 調查日期：2026-12-04
- 用途：巡機簿 wayfinder 地圖試點灰盒規格底下的 research 票
- 標記說明：**已驗證** = 本次親自用 WebFetch 讀到來源原文；**推論** = 由已驗證事實推得，非來源直接陳述；**未驗證** = 本次讀不到來源或來源未涵蓋。
- 注意：WebFetch 對頁面做了摘錄處理，引文為摘錄結果；MDN 相容性表格未能直接讀到時，改讀 MDN 所用的 browser-compat-data (BCD) 原始 JSON，並標註為彙整資料。

## 結論摘要

iOS Safari／WebKit 沒有 Background Sync 也沒有 Periodic Sync，因此「恢復連線後自動在背景重送」在 iPhone 上不成立，灰盒必須以「App 在前景時重送」為唯一保證路徑（開啟 App、visibilitychange、online 事件、手動按鈕）。草稿與待傳照片可放 IndexedDB（含 Blob），但 Safari 分頁中的 App 會在 7 天無互動後被清除可寫入的儲存；WebKit 官方明言已加到主畫面的 web app 不受此 7 天上限，所以灰盒應要求安裝到主畫面，並在未安裝時顯示警示。Service Worker 的首次離線載入必須先在線造訪一次完成 precache，vite-plugin-pwa（Workbox）可處理；更新要用 prompt 模式，避免表單填到一半被重整。共用手機登出時應由應用程式自己清 IndexedDB、Cache Storage 與草稿，Clear-Site-Data 只當輔助。伺服器端以客戶端產生的 UUID 為冪等鍵，搭配唯一約束與 INSERT ... ON CONFLICT DO NOTHING，可做到「重送只出現一筆」；Hono 沒有官方 idempotency middleware，但官方第三方清單列有兩個，建議自己用 PostgreSQL 唯一約束實作。照片先建記錄、再以記錄 id 為冪等單位上傳。

## 1. Background Sync API 與 Periodic Sync 支援度

- Background Synchronization API 在 MDN 標示「Limited availability. This feature is not Baseline because it does not work in some of the most widely-used browsers.」，僅限安全情境（HTTPS），頁面最後修改 2024-04-22。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
- BCD 原始資料：`api.SyncManager` Chrome 49、Firefox 不支援、Safari 不支援、Safari iOS 不支援（mirror Safari）。`api.PeriodicSyncManager` Chrome 80，Firefox、Safari、Safari iOS 皆不支援。**已驗證**（彙整資料）— https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/SyncManager.json 、 https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/PeriodicSyncManager.json
- caniuse（彙整）：Background Sync API，Safari macOS 3.1 至 27.3 及 Technology Preview 不支援，Safari iOS 3.2 至 27.2 不支援，Chrome 49 至 161 支援，Firefox 2 至 161 不支援；全球使用率 78.89%（StatCounter 2026 年 11 月）。**已驗證** — https://caniuse.com/background-sync
- Periodic Background Sync：MDN 同樣標示 Limited availability 且為 Experimental；Chrome 僅對「已安裝並以獨立應用程式啟動」的 web app 授予 `periodic-background-sync` 權限，並依網站參與度決定觸發頻率；頁面最後修改 2026-08-31。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/Web_Periodic_Background_Synchronization_API
- MDN PWA 指南：Background Sync「issuing a background sync request may only be made while the main app is open, and browsers limit the number of retries and the length of time background sync operations can take」；頁面最後修改 2026-09-13。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation
- WebKit 2025 年 Safari 26 beta 的官方 blog 文章未提及 Background Sync。**已驗證**（僅證明該文章未提；不證明其他來源沒有）— https://webkit.org/blog/16993/news-from-wwdc25-web-technology-coming-in-safari-26-beta/
- Workbox 的 Background Sync：失敗請求存入 IndexedDB；原生支援的瀏覽器會自動重送，不支援者「Workbox Background Sync will automatically attempt a replay whenever your service worker starts up」，但此重送要求受 service worker 控制的頁面在執行，效果較差。**已驗證** — https://developer.chrome.com/docs/workbox/modules/workbox-background-sync （頁面未標日期）
- 前景重送替代做法（事實部分）：`online` 事件在瀏覽器取得網路時觸發，但 MDN 註明「shouldn't be used to determine the availability of a particular website」；`navigator.onLine` 「inherently unreliable」，只能當提示，不可據以停用功能。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/Window/online_event 、 https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine （最後修改 2026-11-13）
- **推論**：iOS 上不能依賴任何背景重送。可靠的做法是把佇列放 IndexedDB，在 (a) App 啟動、(b) `visibilitychange` 轉為可見、(c) `online` 事件、(d) 使用者手動「立即重送」、(e) 前景定時器 這些時機，實際對後端發請求（以請求成敗而非 `onLine` 判定連線），搭配指數退避。Chrome/Android 可額外註冊 Background Sync 作為加分，但不得作為驗收依據。
- `visibilitychange` 的 MDN 頁面只證明事件在分頁隱藏或可見時觸發，「行動裝置最後可靠事件」之說未在 MDN 找到。**已驗證**（該說法為未驗證）— https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API

## 2. iOS Safari 限制與儲存配額

- 配額：自 macOS 14／iOS 17 起，瀏覽器 app 每個 origin 約可用總磁碟 60%；嵌入網頁內容的其他 app 約 15%；「If the user has saved the site as a web app on the Home Screen or the Dock, it uses the same origin quota as the browser app」。整體上限瀏覽器 app 為磁碟 80%。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria （最後修改 2026-01-05）；WebKit 原文：https://webkit.org/blog/14403/updates-to-storage-policy/ （2023-08-10）。
- 因此配額差異：加到主畫面與否，在 iOS 17+ 的 origin 配額上沒有差異（WebKit 原文：standalone web app「has the same origin quota and overall quota as when it is opened in a browser app」）。差異在清除規則（見下）。**已驗證**
- 驅逐（eviction）：WebKit 以 origin 為單位整批刪除，採 LRU；有作用中頁面或持久模式的 origin 可能被排除。**已驗證** — https://webkit.org/blog/14403/updates-to-storage-policy/
- 7 天規則（ITP）：MDN 敘述「If an origin has no user interaction, such as click or tap, in the last seven days of browser use, its data created from script will be deleted. Cookies set by server are exempt」。**已驗證** — 同上 MDN 頁。WebKit 原文（2020-03-24）：刪除「all of a website's script-writable storage after seven days of Safari use without user interaction」，範圍含 IndexedDB、LocalStorage、SessionStorage、Service Worker 註冊與快取。**已驗證** — https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/
- 對已安裝 PWA：WebKit 稱「Web applications added to the home screen are not part of Safari and thus have their own counter of days of use. We do not expect the first-party in such a web application to have its website data deleted」（2020-03-24 文章）；WebKit Tracking Prevention 頁（無日期）稱主畫面 web app 的第一方網域「is exempt from ITP's 7-day cap on all script-writeable storage」、ITP 移除網站資料時「always skips that domain」。**已驗證** — https://webkit.org/tracking-prevention/ 。注意：兩份文件都是 WebKit 官方的設計描述，不是對 iOS 26 實機的行為保證。
- iOS 26／Safari 26：「By default, every website added to the Home Screen opens as a web app」，使用者可關閉「Open as Web App」。**已驗證**（2025-06-09）— https://webkit.org/blog/16993/news-from-wwdc25-web-technology-coming-in-safari-26-beta/ 。**推論**：使用者若關掉該開關，該圖示以 Safari 分頁開啟，7 天規則可能重新適用；此交互未見官方文件，**未驗證**。
- `navigator.storage.persist()`：MDN 說明瀏覽器可決定是否核准，Baseline 自 2021-12 起廣泛可用。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist 。WebKit：「WebKit currently grants a request based on heuristics like whether the website is opened as a Home Screen Web App」。**已驗證** — https://webkit.org/blog/14403/updates-to-storage-policy/ 。**推論**：灰盒應在已安裝且已有草稿時呼叫 persist()，但不得假設一定回 true，也不得以它取代「盡快送出」。
- `StorageManager.estimate()`：回傳 usage 與 quota，MDN 註明「not exact」（壓縮、去重、為安全而混淆），quota 會受造訪頻率、加到主畫面等訊號影響；Baseline 自 2023-09。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/estimate 。WebKit 亦稱 quota 是上限而非保證，須處理 `QuotaExceededError`。**已驗證**
- IndexedDB 存 Blob 的可靠性：MDN「Using IndexedDB」頁（2026-09-11）未涵蓋 Blob；IndexedDB 在隱私模式只存在記憶體。**已驗證**（頁面未涵蓋）。**Safari 上 IndexedDB Blob 的歷史問題（例如記憶體或寫入失敗）本次未找到一手來源，未驗證**，需實機測試大量照片寫入。
- Origin Private File System（OPFS）：MDN 標 Baseline 自 2023-03 廣泛可用（最後修改 2025-07-14），但 Safari 細節未能讀到。**已驗證**（可用性）；**Safari 上的容量與穩定性未驗證** — https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system
- **推論（照片策略）**：待傳照片在拍攝後即壓縮縮圖化（降低體積）、以 Blob 存入 IndexedDB，且與表單草稿同一交易寫入，確保不會有「草稿在、照片丟」；單筆待傳量與總量用 estimate() 預警。

## 3. Service Worker 首次離線載入

- `install` 事件在 service worker 安裝／更新時第一個觸發，只發一次，「generally used to populate your browser's offline caching capabilities」；MDN 範例以 `event.waitUntil(caches.open(...).then(cache => cache.addAll([...])))` precache。**已驗證**（頁面最後修改 2026-09-25）— https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API/Using_Service_Workers 、 https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/install_event
- 首次造訪：第一個 service worker 不必等頁面關閉就收到 `activate`；但既有文件必須重新載入才會被控制，除非呼叫 `clients.claim()`。**已驗證** — 同上 Using Service Workers 頁。
- **推論（首次造訪限制）**：service worker 必須先在線安裝並完成 precache，離線才能載入；從未在線開啟過的手機，離線打開 App 一定失敗。MDN 與 Workbox 頁面皆未明文寫出「首次造訪必須在線」這句話（Workbox precaching 頁明說 precache 發生在 install 事件，但未談首次離線），所以這是由機制推得。
- Workbox precaching：「`workbox-precaching` does all of this during the service worker's `install` event」；以 revision 判斷檔案是否變更；`cleanupOutdatedCaches` 可清舊版 precache。**已驗證** — https://developer.chrome.com/docs/workbox/modules/workbox-precaching （未標日期）。Workbox 建議只 precache 關鍵靜態資源、寧少勿多。**已驗證** — https://developer.chrome.com/docs/workbox/precaching-dos-and-donts
- vite-plugin-pwa：以 Workbox 的 `workbox-build` 產生 service worker；precache 預設只含 css、js、html，其他類型要擴充 `globPatterns`。**已驗證** — https://vite-pwa-org.netlify.app/guide/ 、 https://vite-pwa-org.netlify.app/guide/service-worker-precache.html 。Vue 3 提供 `useRegisterSW`（來自 `virtual:pwa-register/vue`）。**已驗證** — https://vite-pwa-org.netlify.app/frameworks/vue.html （官方頁摘錄未顯示 Vue 3 回傳欄位的完整型別，細節未驗證）。
- 更新流程：`registerType: 'autoUpdate'` 會強制 `clientsClaim` 與 `skipWaiting` 為 true，並重載頁面，文件警告「the user can lose data in any browser windows/tabs in which the application is open and is filling in a form」，有表單時建議改用預設的 prompt 模式。**已驗證** — https://vite-pwa-org.netlify.app/guide/auto-update.html 。prompt 模式：在 `onNeedRefresh` 顯示更新提示，使用者確認後呼叫 `updateSW()` 重載。**已驗證** — https://vite-pwa-org.netlify.app/guide/prompt-for-update.html
- **推論（灰盒建議）**：用 prompt 模式；因草稿存在 IndexedDB，即使重載也不應遺失，但仍應在提示更新時確認無「正在編輯且未寫入草稿」的內容；API 請求（/api/*）不得被 navigateFallback 攔截成 index.html（navigateFallback 與 maximumFileSizeToCacheInBytes 在官方 precache 頁未涵蓋，未驗證，實作時查 Workbox 設定文件）。

## 4. 共用手機的資料清除

- `Clear-Site-Data` 指令：`"cache"`、`"cookies"`、`"storage"`、`"executionContexts"`、`"clientHints"`、`"prefetchCache"`、`"prerenderCache"`、`"*"`；僅限安全情境。`"storage"` 清除 localStorage、sessionStorage、IndexedDB（逐一 `deleteDatabase`）、Service worker 註冊（`unregister`）、FileSystem API 資料；MDN 的清單未列 Cache Storage。MDN 頁面最後修改 2025-11-21。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Clear-Site-Data
- W3C 規格為 Working Draft（2017-11-30），自述不宜引用為非進行中的工作；`storage` 含 localStorage、sessionStorage、IndexedDB、WebSQL，並涵蓋 service worker 註冊；Cache Storage 未明列。**已驗證** — https://www.w3.org/TR/clear-site-data/
- 瀏覽器支援（BCD 彙整）：標頭本身 Chrome 61、Firefox 63、Safari 17、Safari iOS 跟隨 Safari；`storage` 與 `cookies` 同上版本；`cache` Chrome 為部分實作（可能仍取自快取、可能卡頓數秒）；`executionContexts` Safari 17 加入、18.3 移除；`clientHints` Safari 不支援。**已驗證**（彙整資料）— https://raw.githubusercontent.com/mdn/browser-compat-data/main/http/headers/Clear-Site-Data.json
- **推論**：Clear-Site-Data 可由登出 API 回應帶出作為輔助，但（a）Cache Storage 是否被清除無一手證據；（b）標頭只在「該回應」到達時才生效，離線登出時不會有回應；（c）iOS 實機行為未驗證。所以登出流程必須由 App 以程式碼清除：關閉並 `indexedDB.deleteDatabase(...)`（或逐表清空）、`caches.keys()` 後逐一 `caches.delete()`、清 localStorage／sessionStorage、必要時 `registration.unregister()`；且清除要在關閉所有開啟連線後執行，否則 deleteDatabase 會被 blocked（此行為屬 IndexedDB 規格，本次未另行讀取，**未驗證**）。
- 多使用者草稿隔離（**推論**）：資料庫名稱或每筆資料帶 `userId`（登入主體 id），查詢一律以目前使用者過濾；使用者 B 登入時看不到 A 的草稿。若選擇「登出不清草稿」，則必須做到上述隔離，並且 A 的草稿在 B 的會話中不得被送出（送出請求用的是當下 token）。
- 未送出草稿登出時的取捨（**推論**，需由產品決定）：
  - 選項 A：有未送出項目時禁止登出，要求先連線送出或明確放棄。安全，但現場人員可能卡住。
  - 選項 B：登出時一律清除，連同未送出草稿一併刪除，並先二次確認。共用手機資料最乾淨，代價是可能丟失巡檢紀錄。
  - 選項 C：保留草稿但加密或以 userId 隔離，下次同一人登入後還原。體驗最好，但共用手機上有資料殘留風險；Web Crypto 金鑰如何保管（不可只靠儲存在同一裝置的金鑰）需另議。
  - 建議灰盒採 A 為預設，加上「強制清除」的二次確認出口。

## 5. Hono／PostgreSQL 端的冪等鍵設計

- IETF 草案 draft-ietf-httpapi-idempotency-key-header：datatracker 頁面顯示目前為 draft-09（2026-11-21），HTTPAPI 工作群組 Active Internet-Draft，目標 Standards Track，到期日 2027-05-25，尚未成為 RFC。**已驗證** — https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/ 。內容：值必須是 String；建議使用 UUID（RFC 9562）或類似的隨機識別碼；重送時（原請求已完成）資源 SHOULD 回與「請求已完成」一致的回應；原請求仍在處理時 SHOULD 回 409；同一鍵搭配不同 payload SHOULD 回 422（僅限使用指紋的資源）；文件要求該操作卻缺少鍵 SHOULD 回 400；資源 MAY 要求時間性金鑰以便到期清除，並 SHOULD 公布到期政策。**已驗證**。**推論**：它仍是草案，可借用語意與狀態碼，但不是穩定標準，不應宣稱符合 RFC。
- UUID：`crypto.randomUUID()` 產生 v4，僅限安全情境，Baseline 自 2022-03。**已驗證** — https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID 。RFC 9562（2024-05）：UUIDv7 為時間排序值（Unix epoch 時間戳）；「Implementations SHOULD NOT assume that UUIDs are hard to guess」，用於安全用途時應用 v4。**已驗證** — https://www.rfc-editor.org/rfc/rfc9562.html 。**推論**：冪等鍵只需唯一性，客戶端用 v4 最簡單（瀏覽器內建）；若想讓主鍵索引依時間排序，可由伺服器在插入時另產 uuidv7() 做主鍵，客戶端的 UUID 只當 `client_request_id`。PostgreSQL 文件（頁面為 PostgreSQL 19，網站橫幅 2026-11-19 發布）列有 `gen_random_uuid()`／`uuidv4()` 與 `uuidv7()`；`uuidv7()` 引入的版本號該頁未載明（**未驗證**，用到時查所用版本的 release notes）— https://www.postgresql.org/docs/current/functions-uuid.html
- 唯一約束：新增 unique constraint 會自動建立 unique B-tree 索引；預設 NULL 不視為相等，除非 `NULLS NOT DISTINCT`。**已驗證** — https://www.postgresql.org/docs/current/ddl-constraints.html 。**推論**：`client_request_id` 欄位設 NOT NULL，並建立 `UNIQUE (user_id, client_request_id)`（作用域含使用者，避免不同使用者鍵互撞）。
- INSERT ... ON CONFLICT：`ON CONFLICT DO NOTHING` 單純不插入該列；RETURNING「Only rows that were successfully inserted, updated, or selected will be returned」。**已驗證** — https://www.postgresql.org/docs/current/sql-insert.html （PostgreSQL 19 文件）。**推論**：用 `DO NOTHING RETURNING id` 時，衝突那次會回 0 列，所以需要第二步以唯一鍵 SELECT 讀回原結果；或使用 `DO UPDATE SET client_request_id = EXCLUDED.client_request_id RETURNING ...`（頁面載明 DO UPDATE 時回傳被更新的衝突列）以單一語句拿到既有列，代價是會產生一次無意義的寫入。兩種都應在整合測試以並發重送驗證。
- 請求雜湊（指紋）比對：草案規定同鍵不同 payload 回 422。**推論**：灰盒可在冪等表存 `request_hash`（正規化後 body 的雜湊），同鍵但雜湊不同回 422；在「巡檢單」這種由客戶端產生、重送內容必然相同的情境，此項可降級為除錯用途，是否納入灰盒由規格決定。
- 重複請求回傳原結果：**推論**，以草案語意為準——重送回與第一次相同的狀態碼與主要欄位（例如 201 與同一個資源 id），或回 200 並帶原資源；選哪個需在規格定死，客戶端把兩者都視為成功。
- 照片上傳冪等（**推論**）：建議兩步——(1) 提交巡檢單時由客戶端為每張照片也帶 UUID（`photo_id`），伺服器建立照片記錄，狀態 pending；(2) 以 `PUT /photos/{photo_id}` 上傳檔案本體，語意上對同一 id 重複上傳即覆蓋同一份內容，天然冪等；上傳完成才把狀態改為 uploaded。這樣表單與照片可分開重試，網路中斷只需重傳尚未完成的照片。分段（chunked）上傳是否需要取決於照片大小；Hono 的 Body Limit middleware 可限制請求體大小。**已驗證**（Body Limit 存在）— https://hono.dev/docs/middleware/builtin/body-limit 。分段上傳的標準（如 tus）本次未讀，**未驗證**。
- 鍵的保留期限：草案只說 MAY 要求時間性金鑰、SHOULD 公布到期政策，沒有固定值。**已驗證**。**推論**：以離線草稿最長可存活的時間定下限（若灰盒允許離線數天到一週，保留期至少要超過該時間再留餘裕）；對巡檢單這種「唯一約束本身就是業務去重」的資源，可永久保留 `client_request_id`（成本低），不另做到期清除。
- Hono 有無官方 idempotency middleware：Hono 文件首頁列出的內建 middleware（Basic Auth、Bearer Auth、Body Limit、Cache、Compress、Context Storage、CORS、ETag、JWT Auth、Logger、Language、Pretty JSON、Secure Headers 等）沒有 idempotency；第三方 middleware 頁面列有「Idempotency」（描述為 Stripe-style idempotency keys）與「idempot-js」（描述為 spec-compliant、支援 redis、postgres、mysql、sqlite 儲存）。**已驗證**（皆為清單中的描述，未讀套件原始碼，品質與維護狀況**未驗證**）— https://hono.dev/docs/ 、 https://hono.dev/docs/middleware/third-party 。**推論**：官方沒有；這個需求靠 PostgreSQL 唯一約束就能做到，建議自行實作，不引入第三方 middleware。

## 對灰盒規格的影響

### 離線範圍建議（推論，需 owner 決定）

1. **離線可做**：開啟已安裝的 App、登入狀態維持、瀏覽必要的唯讀基礎資料（設備清單與巡檢表單定義，需先在線快取）、填寫巡檢表單、拍照、存成本機草稿、檢視「待送出」清單與每筆狀態。
2. **離線不保證**：首次安裝後從未在線開啟的載入；首次登入；新登入或換人登入（需連線驗證）；即時查詢他人資料；背景自動重送（iOS 不支援）。
3. **重送機制**：IndexedDB 佇列加前景重送（啟動、visibilitychange、online、手動按鈕），以真實請求成敗為準，指數退避；每筆草稿在「建立當下」就產生 UUID 並隨資料保存，之後所有重試沿用同一個。Chrome 的 Background Sync 可當加分，不入驗收。
4. **儲存**：要求安裝到主畫面；已安裝後呼叫 `persist()`；用 `estimate()` 在剩餘不足時阻擋拍照並提示；照片縮圖後存 Blob；未安裝（Safari 分頁）時顯示「草稿可能在 7 天無互動後被清除，請盡快送出或安裝」的警示。
5. **更新**：prompt 模式，不自動重載。
6. **共用手機**：登出時有未送出草稿預設禁止並提示；強制清除須二次確認；清除範圍含 IndexedDB、Cache Storage、localStorage、sessionStorage、service worker 註冊；草稿以 userId 隔離。
7. **後端**：`UNIQUE (user_id, client_request_id)`，插入以 ON CONFLICT 處理並回原結果；照片以 `photo_id` 冪等上傳；同鍵異內容回 422（是否納入由規格決定）。

### 可驗收的測試情境清單

| # | 情境 | 通過標準 |
| --- | --- | --- |
| 1 | 已安裝 App、已在線載入過；開飛航模式、填表、拍 3 張照、送出 | 畫面顯示「待送出」1 筆，無錯誤；關閉再開 App 仍在 |
| 2 | 承 1，關閉飛航模式並開啟 App 前景 | 資料庫中該巡檢單只有 1 筆，3 張照片皆為 uploaded；待送出清單清空 |
| 3 | 承 1，在重送過程中強制斷線（上傳到第 2 張時），之後恢復 | 最終仍只有 1 筆單、3 張照片，無重複照片記錄 |
| 4 | 同一請求在伺服器已處理但回應遺失（以測試代理丟掉回應）後重送 | 第二次回傳與第一次相同的資源 id，資料庫仍 1 筆 |
| 5 | 同一個 `client_request_id` 並發送兩次（整合測試） | 只有一列；兩個回應都成功且指向同一資源 |
| 6 | 同鍵、不同內容重送（若採指紋） | 回 422，原紀錄不變 |
| 7 | 新裝置第一次開啟時完全離線 | 明確顯示「需先連線一次」，不出現白畫面 |
| 8 | 已安裝、已在線載入過；離線冷啟動 App | 殼層載入，可進入表單頁 |
| 9 | 有新版本時填表中 | 出現更新提示，未經確認不重載；確認後草稿仍在 |
| 10 | 使用者 A 有未送出草稿時登出 | 依選定策略：被阻擋並提示，或在二次確認後清除 |
| 11 | A 登出後 B 登入 | 看不到 A 的草稿；IndexedDB 與 Cache Storage 中無 A 的資料（以 DevTools 或腳本檢查） |
| 12 | 儲存接近上限（以 estimate() 模擬或填滿） | 阻擋拍照並提示，不丟失既有草稿 |
| 13 | 未安裝（Safari 分頁）開啟 | 顯示草稿可能被清除的警示 |
| 14 | 以 iPhone 實機（iOS 26）做 1、2、8，並把 App 切到背景再回來 | 前景重送被觸發；不依賴任何背景同步 |

## 仍未知／需實機驗證的點

- 已加到主畫面的 PWA 在 iOS 26 實機上，IndexedDB 是否真的 7 天以上都不被清除（WebKit 文件只是設計描述）；使用者關閉「Open as Web App」後的行為。**未驗證**
- Safari／iOS 上 IndexedDB 存較大或大量 Blob 的穩定性、寫入失敗行為與實際容量；OPFS 在 Safari 的細節。**未驗證**
- `persist()` 在 iOS 已安裝 App 的實際回傳值與效果。**未驗證**
- Clear-Site-Data 是否清除 Cache Storage（MDN 與 W3C 草案皆未明列）、在 iOS 實機的行為；deleteDatabase 在有開啟連線時被阻擋的行為。**未驗證**
- vite-plugin-pwa 的 `navigateFallback` 與 `navigateFallbackDenylist` 設定、Vue 3 `useRegisterSW` 完整型別。**未驗證**，實作前查官方文件。
- 分段／可續傳上傳（如 tus）的需要與標準；`uuidv7()` 引入的 PostgreSQL 版本；Hono 第三方 idempotency middleware 的品質。**未驗證**
- Periodic Sync 在 Chrome 需要已安裝並有足夠參與度，是否值得做；iOS 完全不支援，故不列入灰盒。**已驗證**（支援度），價值判斷為推論。
- Safari 7 天規則是否以「Safari 使用天數」計算，與主畫面 App 的計數器具體機制，WebKit 2020 年文章提到「own counter of days of use」，tracking-prevention 頁並未提及該計數器。**部分驗證**
