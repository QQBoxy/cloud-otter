# 海獺盒子

海獺盒子提供兩個管理員共用的公告和帳本。開啟 Web App 會進入 Board 首頁，唯讀顯示公告頁排序最前面的 5 則公告。點選頁首的「海獺盒子」可返回首頁。手機從底部導覽切換公告、記帳或功能表，桌機使用左側導覽。記帳頁直接顯示新增表單和當月清單，右上角可開啟年度統計。記帳統計以台灣時區計算。

網站入口為 [otter.qqboxy.com](https://otter.qqboxy.com/)。

## 地端啟動

macOS 與 Windows 11 x64 都可使用下列流程。需要 Node.js 24 以上與 pnpm 10.21.0。Wrangler 會啟動本機 Worker 與 D1，資料保留在 `.wrangler/state`。

1. 執行 `pnpm install`。
2. 執行下列指令，貼上地端測試密碼，再按 Enter 取得雜湊。輸入時密碼會隱藏。兩個測試帳號各執行一次。

   ```sh
   pnpm hash-password
   ```

3. 如果專案根目錄還沒有 `.dev.vars`，先複製範本。

   ```sh
   cp -n .dev.vars.example .dev.vars
   ```

   Windows PowerShell 使用 `Copy-Item .dev.vars.example .dev.vars`。

   在 `.dev.vars` 填入兩個不同帳號、各自的密碼雜湊，以及用下列指令產生的 Session 金鑰。

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   ```

4. 執行 `pnpm db:local` 套用 migration。在另一個終端機進入同層的 `otter-broker` repo，執行 `npm ci`，並在該 repo 的 `.dev.vars` 設定地端測試用的 `BROKER_TOKEN`。執行 `npx wrangler dev --local --port 8785` 啟動 Broker。
5. 回海獺盒子執行 `pnpm dev`，用瀏覽器開啟 [http://127.0.0.1:8787](http://127.0.0.1:8787)。Wrangler 會透過本機的跨 Worker 綁定找到 Broker。

## 驗證

單元測試和整合測試都在本機執行。GitHub Actions 執行型別檢查、Lint 和正式部署。

```sh
pnpm typecheck
pnpm lint
pnpm test
```

整合測試會在暫存目錄啟動獨立的本機 Worker 和 D1，驗證共用帳本、跨月跨年、登入續期，以及兩個 Worker 間的裝置控制與狀態推送。測試會自行啟動 Broker，預設從同層的 `otter-broker` repo 讀取程式碼，也可透過 `OTTER_BROKER_DIR` 指定路徑。瀏覽器驗收時，可用兩個不同的瀏覽器工作階段登入，確認公告排序與記帳資料共用。

## 加入主畫面

在 iPhone 的 Safari 用「分享 → 加入主畫面」，或在 Android 的 Chrome 選「安裝應用程式／加入主畫面」。從圖示開啟時沿用網站的登入檢查。Web App 的登入效期在成功使用後重新起算 7 天。離線開啟會顯示連線提示。

## 提醒

兩個帳號共用「提醒」清單，都可以新增、編輯和刪除。每筆提醒可勾選一位或兩位收件人，新增時預先勾選目前登入的帳號。提醒可指定日期、每天或每週執行，每週可選多個星期幾，時間以台灣時間為準。

在各台要接收提醒的裝置按「啟用推播」，再按「發送測試推播」確認。iPhone 或 iPad 需先將海獺盒子加入主畫面，並從主畫面開啟後授權。推播會送到收件帳號所有已啟用的裝置，登出後仍可接收。若使用共用裝置，可以在登出前停用推播。同一個瀏覽器訂閱重新啟用後會歸到當下登入的帳號。

### Web Push 金鑰

執行以下指令產生一組 P-256 VAPID 金鑰並保管輸出。在本機將輸出填入 `.dev.vars`。正式環境則在 Cloudflare 的 production Worker 設定 `VAPID_PUBLIC_KEY` 和 `VAPID_PRIVATE_KEY` 為 Secrets。推播亦可透過 `VAPID_SUBJECT` 設定聯絡網址或 `mailto:`，預設使用海獺盒子網址。保留同一組金鑰，換金鑰時各裝置需重新訂閱。

```sh
node --input-type=module -e "import { generateKeyPairSync } from 'node:crypto'; const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }); const { x, y, d } = privateKey.export({ format: 'jwk' }); const key = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]); console.log('VAPID_PUBLIC_KEY=' + key.toString('base64url')); console.log('VAPID_PRIVATE_KEY=' + d)"
```

部署後，Cron 每分鐘從快取找出該分鐘的提醒，依設定的提醒對象發送。新增、修改或刪除提醒時會完整更新快取。地端可手動觸發排程。 [Cloudflare Cron 本機測試](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

## 交易 API

- `GET /api/transactions?month=2026-11&offset=0&limit=10` 查詢台灣時間的月明細。回傳當頁的 `data`、整月筆數 `total` 和整月支出 `price`（新台幣元）。預設從第 0 筆開始，每頁 10 筆，最多 100 筆。同一交易時間依交易 ID 由新到舊排列。
- 記帳頁位於 `/transaction`，年度統計位於 `/transaction/total`。切換年份或月份會直接更新資料。
- `GET /api/transactions/summary?year=2026` 回傳全年和各月的筆數及金額。記帳頁以 `GET /api/transactions/years` 取得已有交易的年份，並加上當年。
- `POST /api/transactions` 新增一筆支出。送出 `name` 品項和 `price` 金額（新台幣元，最多兩位小數），以及 `occurredAt` 含時區的 ISO 8601 交易時間，精度至毫秒。
- `GET`、`PATCH`、`DELETE /api/transactions/:id` 分別讀取、修改、刪除個別支出。
- 呼叫 API 須先登入。寫入需帶同源的 `Origin`，API 用戶端可另外呼叫 `POST /api/sessions/current/renewals` 更新目前的登入效期。

## 裝置整合

海獺盒子透過 `OTTER_BROKER` 綁定呼叫獨立的 Otter Broker。裝置頁登入後使用同源的唯讀 WebSocket 接收電風扇與小夜燈狀態。掃地機的最後一筆操作仍從 D1 讀取。

跨 repo 變更需先讓 Otter Broker 的相容版本上線，再合併海獺盒子的 PR。切換後可在 Cloudflare 用量頁確認舊的 `FanBroker` 和 `NightLightBroker` 不再累積 duration。

## Release Notes

正式部署成功後，GitHub Actions 會用 git-cliff 根據 commit 訊息計算版號，把標籤加到已上線的 commit，並建立 GitHub Release 草稿。第一個版本是 `v0.1.0`。之後 `feat:` 會升次版本、`fix:` 會升修補版，重大變更會升主版本。只有 `ci:`、`docs:` 或 `chore:` 的變更會跳過升版。

部署流程會在切換 Worker 版本前套用正式 D1 migration，部署用的 Cloudflare API Token 需能寫入正式 D1。

正式站自訂網域 `otter.qqboxy.com` 由 Cloudflare 控制台的 Worker「Domains & Routes」管理。CI 部署會更新 Worker 和 Cron 排程。

驗收後，在 GitHub 的 Releases 頁面確認草稿內容，再按 **Publish release** 發布。

修改發版流程後，在本機執行 `bash test/release-draft.test.sh`，檢查標籤與草稿的建立和重跑行為。
