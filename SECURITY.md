# Security Policy

Watnexis takes user privacy and security seriously. We appreciate responsible reports that help us identify and address vulnerabilities.

**繁體中文：**Watnexis 重視使用者隱私與安全，感謝以負責任方式回報問題，協助我們確認及處理漏洞。

## Reporting a Vulnerability

Please do not publish details of an unpatched vulnerability in a public GitHub Issue, pull request, or discussion.

Watnexis does not currently have a dedicated security email address. We have not confirmed whether GitHub private vulnerability reporting is enabled for this repository. If GitHub offers a **Report a vulnerability** option in the repository’s Security area, use that private reporting option.

If no private reporting option is available, do not post technical details publicly. You may open a minimal public issue asking the maintainers for a private contact route; do not include the affected endpoint, exploit steps, code, or user data. Do not assume that a private reporting channel is available until the repository confirms it.

When a private channel is available, include a concise description of the issue, affected component, impact, and safe reproduction steps. Avoid including real user data or credentials.

**繁體中文：**請勿在公開 GitHub Issue、Pull Request 或討論區公開尚未修復漏洞的細節。

目前 Watnexis 沒有專用安全回報電子郵件，也尚未確認此 Repository 是否啟用 GitHub 私人漏洞回報。若 Repository 的 Security 頁面提供 **Report a vulnerability**，請使用該私人回報功能。

若沒有私人回報選項，請勿公開技術細節。你可以只建立一則簡短公開 Issue，詢問維護者是否有私人聯絡方式；不要附上受影響端點、利用步驟、程式碼或使用者資料。在 Repository 明確顯示前，請勿假設私人回報管道已啟用。

若已有私人管道，請簡要說明問題、受影響元件、可能影響及安全的重現方式。不要附上真實使用者資料或憑證。

## Responsible Disclosure

Please give maintainers a reasonable opportunity to investigate and address a report before sharing technical details publicly. Coordinate any public disclosure with the maintainers where possible. Do not access, alter, or expose other users’ data while investigating.

**繁體中文：**請給予維護者合理時間調查與修復，再公開技術細節；如可行，請先與維護者協調公開時間。調查時不得存取、修改或揭露其他使用者的資料。

## Sensitive Information

Do not include real pairing codes, PINs, receiver or sender tickets, IP addresses, file or text contents, API tokens, TURN credentials, private keys, or other secrets in public reports, screenshots, logs, or test data. Redact sensitive values before sharing diagnostic information.

**繁體中文：**請勿在公開回報、截圖、日誌或測試資料中包含真實配對碼、PIN、接收或傳送 Tickets、IP 位址、檔案或文字內容、API Token、TURN 憑證、私鑰或其他 Secret。分享診斷資料前請先遮蔽敏感內容。

## Scope

This policy covers security issues in:

- Cloudflare Worker request handling and room lifecycle.
- WebSocket signaling and message validation.
- WebRTC DataChannel file and text transfers.
- PIN creation, verification, and rate limiting.
- The frontend, PWA manifest, and Service Worker.
- Data cleanup and privacy behavior implemented by the application.

**繁體中文：**本政策涵蓋 Cloudflare Worker 請求處理與房間生命週期、WebSocket 信令及訊息驗證、WebRTC DataChannel 檔案與文字傳輸、PIN 建立與驗證及限流、前端、PWA manifest、Service Worker，以及應用程式實作的資料清理與隱私行為。

## Response

Maintainers will make reasonable efforts to acknowledge, assess, and address vulnerability reports. Response and remediation times depend on severity, reproducibility, and maintainer availability. No fixed response or remediation deadline is guaranteed.

**繁體中文：**維護者會盡力確認、評估及處理漏洞回報。回覆與修復時間會依嚴重程度、可重現性及維護者狀況而異，不承諾固定回覆或修復期限。
