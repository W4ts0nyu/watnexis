@echo off
chcp 65001 >nul
echo 此舊部署入口已停用，避免部署到錯誤的 Worker 或 Pages 專案。
echo.
echo 正式部署請在專案目錄執行：
echo   npm run deploy
echo.
echo 此入口不會登入 Cloudflare，也不會部署任何內容。
exit /b 1
