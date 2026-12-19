# Watnexis

**A browser-based way to transfer files, text, and links between your devices.** Watnexis uses a short pairing code and WebRTC DataChannel. No user account is required.

- Website: [watnexis.watsonyu.workers.dev](https://watnexis.watsonyu.workers.dev/)
- GitHub: [W4ts0nyu/watnexis](https://github.com/W4ts0nyu/watnexis)
- License: MIT

[繁體中文](#watnexis繁體中文)

## 1. Project Overview

Watnexis lets you send files, text, or HTTP/HTTPS links between devices using a six-digit code or QR code. Cloudflare Workers and Durable Objects coordinate pairing and WebRTC signaling. File and text payloads travel through a WebRTC DataChannel; the Worker does not store those payloads.

## 2. Features

- Transfer files, plain text, and HTTP/HTTPS links.
- Pair devices with a six-digit code or QR code.
- Choose a room lifetime of 5, 10, or 30 minutes.
- Optionally protect a room with a 4–12 character PIN.
- Enable “Burn after reading” or allow another receiver to join again before the room expires.
- Install the web app as a PWA on supported browsers.
- Use optional TURN relay credentials when configured by the operator.

## 3. How It Works

1. The sender selects files or enters text or a link, then chooses the room lifetime and optional PIN and burn setting.
2. Watnexis creates a six-digit code and QR code for the room.
3. The receiver opens the website, scans the QR code or enters the code, and enters the PIN if requested.
4. The Worker validates access and relays WebRTC signaling. The devices establish a DataChannel and transfer the content.
5. The receiver downloads the files or copies the text. A room configured to burn is cleared after one completed transfer. Otherwise, another receiver can join until the room expires.

## 4. Transfer Limits

| Limit | Maximum |
| --- | ---: |
| File size | 100 MiB per file |
| Total file size | 200 MiB per transfer |
| Number of files | 20 per transfer |
| Text or link payload | 1 MiB |

File selection and drag-and-drop use the same limits. The receiver also checks the declared and received sizes.

## 5. Privacy & Security

- The Worker handles pairing, room metadata, PIN verification, rate limiting, and WebRTC signaling. It does not store file or text payloads in the normal transfer flow.
- The Worker receives the client source IP and signaling data. Room metadata, including a PIN hash and salt when applicable, one-use tickets, and expiry information, is kept in Durable Object storage until room cleanup or expiry. Rate-limit counters are stored separately.
- The PIN is an access check. It is sent to the Worker over HTTPS for verification and is not an end-to-end encryption key.
- WebRTC DataChannel uses DTLS for transport encryption. Watnexis does not add independent application-layer end-to-end encryption or cryptographic identity verification between participants.
- With STUN direct connectivity, participants may be able to see each other’s public IP addresses. Cloudflare and Google STUN are configured. TURN is an optional relay; it may be unavailable, and Watnexis does not force relay-only connections.
- Recent transfer entries are held in the page’s memory and include details such as the room code, file label or count, size, status, and time. They are cleared when the page is reloaded. The selected theme is stored in `localStorage`.
- The Service Worker caches the app shell and successful GET responses. A page opened with a pairing code in its URL may therefore leave that URL in browser Cache Storage. Browser cache behavior and retention are controlled partly by the browser.
- Application cleanup does not establish how long Cloudflare platform logs, backups, or recovery data are retained. Watnexis cannot guarantee zero retention or anonymity.

Do not send sensitive content to someone you do not trust. Confirm the recipient before sharing a pairing code.

## 6. Technology Stack

- **Frontend:** HTML, CSS, and JavaScript.
- **Backend and signaling:** Cloudflare Workers and WebSocket.
- **Room state and rate limiting:** SQLite-backed Cloudflare Durable Objects (`TransferRoom` and `RateLimiter`).
- **Device-to-device transport:** WebRTC DataChannel with DTLS; optional Cloudflare Realtime TURN relay.
- **PWA:** Web App Manifest and Service Worker.

Cloudflare usage quotas apply to the pairing and connection services and may change with the selected plan. In the normal direct WebRTC path, file payloads do not pass through the Worker as file-transfer traffic. TURN relay use may involve additional traffic or charges; check the applicable Cloudflare terms and plan before enabling it.

## 7. PWA & Android Support

The PWA includes an installable manifest, app icons, and a Service Worker that caches app resources. Share Target is not enabled. Offline caching does not make pairing or transfers available without a network connection.

Capacitor scripts and a GitHub Actions workflow provide an **experimental Android debug-build path**. This is not a signed production release or a promise of Android store support.

## 8. Known Limitations

- Interrupted transfers cannot resume automatically. Create a new room and send the content again.
- There is no application-layer end-to-end encryption or cryptographic peer identity verification.
- STUN connections can reveal public IP addresses to the other participant. TURN is optional and not guaranteed to be available.
- Large-file receiving buffers chunks in browser memory and builds a Blob; available device memory and browser download behavior can limit transfers.
- PWA caching is not a zero-local-data mode. The browser may retain cached GET responses, including a page URL containing a pairing code.
- Browser, network, and Cloudflare platform behavior can affect availability and data retention.

## 9. Local Development

Requirements: Node.js 20 or newer and npm.

```bash
npm install
npm run check
node --check public/sw.js
node --test tests/privacy-retention.test.mjs
npm run dev
```

`npm run dev` builds the local CSS and starts Wrangler’s local development server using the repository’s Wrangler configuration. `npm run check` checks the frontend and Worker JavaScript syntax. The Node test file covers Durable Object cleanup and selected security and frontend invariants; it is not a complete browser compatibility suite.

## 10. Self-hosting

You need your own Cloudflare account and your own Worker and Durable Object configuration. Do not deploy using another operator’s production settings. Create a private Wrangler configuration for your account and Worker, including the `public` assets binding and the `TransferRoom` and `RateLimiter` SQLite-backed classes. Review all Durable Object lifecycle changes before deployment.

The repository’s `npm run dev` and `npm run deploy` scripts use the root `wrangler-final.toml`. For a separate self-host configuration, build the CSS and pass your own configuration explicitly:

```bash
npm run build:css
npx wrangler dev --config ./your-wrangler.toml
npx wrangler deploy --config ./your-wrangler.toml
```

TURN is optional. If you enable it, provide `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` through Wrangler Secrets for your own Worker. Never put TURN credentials, Cloudflare API tokens, or other secrets in source files, commits, or issue reports. Without TURN credentials, the application falls back to STUN.

## 11. Contributing

Issues and contributions are welcome through [GitHub](https://github.com/W4ts0nyu/watnexis). Before submitting a change, run the checks in [Local Development](#9-local-development). Do not include credentials, private configuration, personal data, or local Durable Object databases in a contribution.

## 12. License

Watnexis is released under the [MIT License](LICENSE).

---

# Watnexis（繁體中文）

**在自己的裝置之間傳送檔案、文字與連結的瀏覽器工具。** Watnexis 使用六位數配對碼及 WebRTC DataChannel，不需要建立使用者帳號。

- 官方網站：[watnexis.watsonyu.workers.dev](https://watnexis.watsonyu.workers.dev/)
- GitHub：[W4ts0nyu/watnexis](https://github.com/W4ts0nyu/watnexis)
- 授權：MIT

## 1. 專案介紹

Watnexis 讓你透過六位數代碼或 QR Code，在裝置間傳送檔案、文字或 HTTP／HTTPS 連結。Cloudflare Workers 與 Durable Objects 負責配對及 WebRTC 信令；內容透過 WebRTC DataChannel 傳輸，Worker 不會儲存這些內容。

## 2. 功能

- 傳送檔案、純文字及 HTTP／HTTPS 連結。
- 使用六位數配對碼或 QR Code 配對裝置。
- 選擇 5、10 或 30 分鐘房間效期。
- 可選擇設定 4–12 個字元的提取密碼。
- 可啟用「取後即焚」，或允許其他接收端在房間到期前再次加入。
- 支援在相容瀏覽器安裝為 PWA。
- 管理者設定完成時，可使用選配的 TURN 中繼憑證。

## 3. 使用方式

1. 傳送端選擇檔案或輸入文字／連結，再設定房間效期、選填密碼及焚毀選項。
2. Watnexis 建立六位數代碼及 QR Code。
3. 接收端開啟網站、掃描 QR Code 或輸入代碼，並在需要時輸入密碼。
4. Worker 驗證存取權限並轉送 WebRTC 信令；兩台裝置建立 DataChannel 後傳送內容。
5. 接收端下載檔案或複製文字。取後即焚房間在一次傳輸完成後清除；否則其他接收端可在房間到期前再次加入。

## 4. 傳輸限制

| 限制 | 上限 |
| --- | ---: |
| 單一檔案 | 100 MiB |
| 單次傳輸總容量 | 200 MiB |
| 單次檔案數量 | 20 個 |
| 文字或連結內容 | 1 MiB |

檔案選擇與拖放使用相同限制。接收端也會檢查檔案清單及實際收到的大小。

## 5. 隱私與安全

- Worker 處理配對、房間 metadata、密碼驗證、限流及 WebRTC 信令；正常傳輸流程不會將檔案或文字內容送入 Worker 儲存。
- Worker 會收到來源 IP 與信令資料。房間 metadata 會暫存在 Durable Object，包括需要時的 PIN hash/salt、一次性 tickets 及到期時間，直到清理或到期；限流計數另行保存。
- PIN 是存取驗證。它會透過 HTTPS 傳給 Worker 驗證，不是端對端加密金鑰。
- WebRTC DataChannel 使用 DTLS 傳輸加密。Watnexis 沒有額外的應用層端對端加密，也沒有配對雙方的密碼學身分驗證。
- 使用 STUN 直連時，通訊雙方可能看到彼此的公開 IP。設定中包含 Cloudflare 與 Google STUN。TURN 是選配中繼，可能無法使用；Watnexis 不會強制所有連線只走中繼。
- 最近傳輸紀錄暫存在目前分頁記憶體，包含配對碼、檔案名稱或數量、大小、狀態及時間等資料；重新載入頁面後清空。主題設定會存入 `localStorage`。
- Service Worker 會快取應用程式資源及成功的 GET 回應。若開啟網址中含有配對碼的頁面，該網址可能留在瀏覽器 Cache Storage。瀏覽器也會影響快取行為及保存時間。
- 應用程式清理流程無法確認 Cloudflare 平台日誌、備份或復原資料的保存期限。Watnexis 不保證零留存或匿名。

請勿向不信任的對象傳送敏感內容，分享配對碼前先確認接收者。

## 6. 技術架構

- **前端：**HTML、CSS、JavaScript。
- **後端與信令：**Cloudflare Workers、WebSocket。
- **房間狀態與限流：**SQLite-backed Cloudflare Durable Objects（`TransferRoom`、`RateLimiter`）。
- **裝置間傳輸：**使用 DTLS 的 WebRTC DataChannel；可選 Cloudflare Realtime TURN 中繼。
- **PWA：**Web App Manifest、Service Worker。

Watnexis 使用 Cloudflare 配對及連線服務，因此會受 Cloudflare 平台使用額度限制，額度依方案而異且可能變更。一般直接 WebRTC 傳輸時，檔案內容不會作為檔案流量經過 Worker。使用 TURN 中繼可能產生額外流量或費用；啟用前請確認適用的 Cloudflare 方案與條款。

## 7. PWA 與 Android 支援

PWA 提供可安裝的 manifest、圖示與 Service Worker，並會快取應用程式資源。專案不啟用 Share Target。離線快取不代表可在沒有網路時配對或傳輸。

專案提供 Capacitor 指令與 GitHub Actions Debug APK 建置流程，Android 支援目前屬於**實驗性建置流程**，不代表已提供簽章正式版或 Android 商店支援。

## 8. 已知限制

- 傳輸中斷後不會自動續傳；需要重新建立房間並重新傳送。
- 沒有應用層端對端加密，也沒有配對雙方的密碼學身分驗證。
- STUN 連線可能讓接收雙方看到公開 IP；TURN 為選配，且不保證可用。
- 接收大型檔案時，瀏覽器會在記憶體累積分塊並建立 Blob；裝置記憶體與瀏覽器下載行為可能限制傳輸。
- PWA 快取不代表本機完全不留資料。瀏覽器可能快取成功的 GET 回應，包括含配對碼的頁面網址。
- 可用性與資料保存也受瀏覽器、網路及 Cloudflare 平台行為影響。

## 9. 本機開發

需求：Node.js 20 或更新版本，以及 npm。

```bash
npm install
npm run check
node --check public/sw.js
node --test tests/privacy-retention.test.mjs
npm run dev
```

`npm run dev` 會先建置 CSS，再使用專案 Wrangler 設定啟動本機開發伺服器。`npm run check` 檢查前端及 Worker JavaScript 語法。Node 測試涵蓋 Durable Object 清理與部分安全／前端條件，不等同完整瀏覽器相容性測試。

## 10. 自行部署

你需要自己的 Cloudflare 帳號，以及自己的 Worker 與 Durable Object 設定。不要使用其他管理者的正式環境設定部署。請為自己的帳號與 Worker 建立私有 Wrangler 設定，包含 `public` 靜態資源 binding，以及 SQLite-backed 的 `TransferRoom`、`RateLimiter` class；部署前檢查 Durable Object lifecycle 變更。

本專案的 `npm run dev` 與 `npm run deploy` 使用根目錄的 `wrangler-final.toml`。若要使用自行建立的設定，請先建置 CSS，再明確指定設定檔：

```bash
npm run build:css
npx wrangler dev --config ./your-wrangler.toml
npx wrangler deploy --config ./your-wrangler.toml
```

TURN 是選配功能。若要啟用，請透過 Wrangler Secrets 為自己的 Worker 設定 `TURN_KEY_ID` 與 `TURN_KEY_API_TOKEN`。不要把 TURN 憑證、Cloudflare API Token 或其他 Secret 寫入原始碼、提交或 issue。未設定 TURN 憑證時，應用程式會退回使用 STUN。

## 11. 參與貢獻

歡迎透過 [GitHub](https://github.com/W4ts0nyu/watnexis) 回報問題或提交貢獻。提交前請執行[本機開發](#9-本機開發)中的檢查。請勿在貢獻中加入憑證、私人設定、個人資料或本機 Durable Object 資料庫。

## 12. 授權

Watnexis 採用 [MIT License](LICENSE)。
