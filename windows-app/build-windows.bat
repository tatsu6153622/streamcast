@echo off
chcp 65001 >nul
echo === StreamCast Windows Desktop App Build ===
echo.
where node >nul 2>&1
if not %errorlevel%==0 (
    echo Node.js (v18以上) がインストールされていません。https://nodejs.org/ からインストールしてください。
    pause
    exit /b 1
)
call npm install
if not %errorlevel%==0 (
    echo npm install に失敗しました。
    pause
    exit /b 1
)
call npm run dist
if not %errorlevel%==0 (
    echo ビルドに失敗しました。
    pause
    exit /b 1
)
echo.
echo 完了: dist\ フォルダにインストーラー (.exe) とポータブル版 (.exe) が生成されました。
pause
