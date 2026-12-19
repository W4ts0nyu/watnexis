# Changelog

Notable changes to Watnexis are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Items under **Unreleased** describe work in the current project tree and are not presented as a published release. Release dates are omitted when they have not been verified.

## [Unreleased]

### Added

- Added visible file-limit guidance and specific validation messages for file selection and drag-and-drop: 100 MiB per file, 200 MiB total, and 20 files. The existing text limit is 1 MiB.
  - 新增檔案限制說明，以及選檔和拖放超限時的具體訊息：單檔 100 MiB、總容量 200 MiB、最多 20 個檔案。既有文字上限為 1 MiB。
- Added bilingual project documentation, including README, contribution guidance, and security reporting guidance.
  - 新增雙語 README、貢獻指南與安全漏洞回報政策。
- Added homepage favicon and site-name metadata for search and link previews.
  - 新增首頁 favicon 與網站名稱 metadata。

### Changed

- Disabled PWA Share Target and removed its share-upload handling; retain cleanup of the legacy share cache during Service Worker activation.
  - 停用 PWA Share Target 並移除分享上傳處理；Service Worker 啟用時仍會清除舊分享快取。
- Enabled repeat receiving in non-burn rooms during the room lifetime, using a fresh WebRTC connection for each receiver.
  - 非焚毀房間可在有效期限內重複接收，每次接收建立新的 WebRTC 連線。
- Updated the local LICENSE attribution to `Copyright (c) 2026 Watson`.
  - 將本機 LICENSE 版權署名更新為 `Copyright (c) 2026 Watson`。

### Fixed

- Improved room and rate-limit cleanup for expiry, cancellation, completion, and abnormal disconnection.
  - 改善房間及限流資料在到期、取消、完成與異常斷線後的清理。
- Released completed non-burn receiver sessions so a subsequent receiver can join without reusing a closed DataChannel.
  - 完成非焚毀傳輸後釋放接收端工作階段，讓下一位接收者使用新的 DataChannel。

### Security

- Added validation and size limits for WebSocket signaling and DataChannel messages, including ICE candidate bounds and transfer-state checks.
  - 加強 WebSocket 信令與 DataChannel 訊息驗證及大小限制，並限制 ICE 候選數量與檢查傳輸狀態。
- Improved cleanup of room metadata, tickets, and browser-side transfer resources on completion or interruption.
  - 改善完成或中斷時房間 metadata、tickets 與瀏覽器傳輸資源的清理。

## [1.3.0]

### Added

- Added detection and handling for WebRTC PeerConnection, DataChannel, and WebSocket disconnections and errors.
  - 新增 WebRTC PeerConnection、DataChannel 與 WebSocket 斷線及錯誤偵測處理。

### Changed

- Updated the project display name and related page title, PWA name, Service Worker cache name, npm package name, Capacitor display name, and documentation to Watnexis.
  - 將專案顯示名稱及相關頁面標題、PWA 名稱、Service Worker 快取名稱、npm 套件名稱、Capacitor 顯示名稱與文件更新為 Watnexis。
- Preserved existing Cloudflare project identifiers, production URL, and Android application ID for compatibility.
  - 為維持相容性，保留既有 Cloudflare 專案識別、正式網址與 Android application ID。

### Fixed

- Stop the send flow and show an error after an interrupted transfer, rather than marking incomplete content as successful.
  - 傳輸中斷時停止傳送並顯示錯誤，不將未完成內容標示為成功。

### Security

- No separate security changes are recorded in the v1.3.0 release notes.
  - v1.3.0 發行說明未記錄獨立的安全性變更。
