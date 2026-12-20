# 專案開發規範

## 正式環境部署

- 所有正式環境變更都必須先開 PR，依 GitHub 的審查與檢查流程合併到 `main`，再由 GitHub Actions 部署。熱修正也適用。
- 禁止直接推送到 `main`，或透過 Wrangler、Cloudflare 控制台、API 等方式繞過 PR 與 CI 直接部署正式環境。

## RESTful API

- 以資源為中心設計 API。路徑以名詞表示資源，操作由 HTTP 方法表達。
- 依 RFC 9110 與 RFC 5789 選擇 HTTP 方法，遵守其安全性與冪等性語意。讀取操作不得變更資源狀態。
- 依請求的實際結果回傳符合 HTTP 語意的狀態碼，區分成功、用戶端錯誤與伺服器端錯誤。

## 資料庫查詢

- Worker 的 D1 查詢使用 Drizzle 的型別化查詢 API，由 Drizzle 綁定動態值。SQL 檔用於 D1 migration。
