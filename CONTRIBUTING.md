# Contributing to Watnexis

English is the primary language of this guide. Traditional Chinese notes are provided in each section.

## Welcome

Thank you for your interest in Watnexis. Users and developers are welcome to report problems, suggest improvements, and contribute code.

**繁體中文：**歡迎使用者與開發者參與 Watnexis，回報問題、提出建議或貢獻程式碼。

## Reporting Bugs

Please report bugs through [GitHub Issues](https://github.com/W4ts0nyu/watnexis/issues) and use the **Bug Report** template. Include clear steps to reproduce the problem, what you expected to happen, what happened instead, and relevant browser or device details. Do not include private files, PINs, tickets, API tokens, or other credentials.

**繁體中文：**請透過 GitHub Issues 回報錯誤，並使用 **Bug Report** 範本。請提供清楚的重現步驟、預期結果、實際結果及相關瀏覽器或裝置資訊。不要附上私人檔案、PIN、ticket、API Token 或其他憑證。

## Suggesting Features

Use the **Feature Request** template in [GitHub Issues](https://github.com/W4ts0nyu/watnexis/issues) to suggest a feature. Explain the problem it would solve and how you expect it to work.

**繁體中文：**提出功能建議時，請使用 GitHub Issues 的 **Feature Request** 範本，說明想解決的問題及預期使用方式。

## Development Guidelines

- Keep code focused, clear, and simple.
- Avoid adding third-party dependencies unless they are necessary.
- Consider compatibility across supported browsers and devices.
- Preserve existing WebRTC file and text transfer behavior.
- Minimize data collection, retention, and exposure.
- Never commit API tokens, secrets, private keys, account credentials, or local environment files.

**繁體中文：**

- 程式碼保持簡潔、清楚，並聚焦於需要處理的問題。
- 除非確有需要，避免新增第三方依賴。
- 考量不同瀏覽器與裝置的相容性。
- 不要破壞既有 WebRTC 檔案與文字傳輸功能。
- 遵守資料最小化原則，減少收集、保存及暴露的資料。
- 絕不可提交 API Token、Secret、私鑰、帳號憑證或本機環境檔案。

## Testing

After making changes, run:

```bash
npm run check
node --check public/sw.js
node --test tests/privacy-retention.test.mjs
```

Include the results in your pull request description. If a test cannot be run, explain why.

**繁體中文：**修改後請執行以上檢查，並在 Pull Request 中回報結果。若有測試無法執行，請說明原因。

## Pull Requests

Before opening a pull request, test your changes and describe what changed and why. Link the related issue when one exists. Mention relevant browser or device testing and any limitations. Keep each pull request focused on a clear set of changes.

**繁體中文：**提交 Pull Request 前請先測試，並說明修改內容與原因。有相關 Issue 時請附上連結，也請說明相關瀏覽器／裝置測試及尚存限制。每個 PR 請聚焦於一組清楚的修改。

## Code of Conduct

Please keep discussions respectful, friendly, and constructive. Focus on the issue and its evidence, and be open to differing views.

**繁體中文：**請保持尊重、友善及理性的交流。討論時聚焦於問題與證據，也尊重不同意見。
