@echo off
chcp 65001 >nul
echo === StreamCast Android App Build ===
echo.
if exist gradlew.bat (
    call gradlew.bat assembleDebug
) else (
    where gradle >nul 2>&1
    if %errorlevel%==0 (
        gradle assembleDebug
    ) else (
        echo Android Studio でこのフォルダ (android-app) を開いて Build ^> Build APK を実行するか、Gradle をインストールしてください。
        pause
        exit /b 1
    )
)
echo.
echo 完了: app\build\outputs\apk\debug\app-debug.apk
pause
