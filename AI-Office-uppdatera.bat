@echo off
rem AI Office: hamtar senaste andringarna fran GitHub och bygger om.
cd /d "%~dp0"

echo Hamtar andringar...
call git pull || goto :fel
echo Installerar paket...
call npm install || goto :fel
echo Bygger...
call node esbuild.js || goto :fel
call npm run build:webview || goto :fel

echo.
echo Klart! Starta med AI-Office-start.bat
pause
exit /b 0

:fel
echo.
echo Nagot gick fel. Kopiera texten ovan och skicka den till Claude.
pause
exit /b 1
