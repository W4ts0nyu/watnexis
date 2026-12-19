# Watnexis v1.3.0 — Release Notes

## 變更

- 專案顯示名稱更新為 Watnexis。
- 更新網頁標題、PWA 名稱、Service Worker 快取名稱、npm 套件名稱、Capacitor 顯示名稱及文件。
- 保留既有 Cloudflare Worker／Pages 專案識別、正式 Worker URL 與 Android appId，避免無意間遷移後端資源或造成 Android 被視為新 App。
- 新增 WebRTC PeerConnection、DataChannel 與 WebSocket 斷線／錯誤偵測。
- 傳輸中斷時停止傳送流程、顯示錯誤狀態，並避免將未完成傳輸標示為成功。

## 已知限制

- 不支援自動重連或斷點續傳；斷線後需重新建立房間並重新傳輸。
- 接收端仍將單一檔案分塊保留於記憶體後組成 Blob；超大型檔案仍受裝置記憶體限制。
- 本次只完成靜態程式碼修改與語法檢查，尚未完成真實雙裝置斷線測試或 Cloudflare 正式部署驗證。

## 驗證

- `node --check public/app.js`
- `node --check worker/index.js`
- `npm run check`
- JSON 格式檢查（package、manifest、Capacitor）
