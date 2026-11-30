@echo off
rem AI Office: bygger (forsta gangen) och startar kontoret i webblasaren.
cd /d "%~dp0"

where node >nul 2>nul || (
  echo Node.js saknas. Installera Node.js 20 eller senare fran https://nodejs.org och kor igen.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installerar paket - forsta gangen tar det nagra minuter...
  call npm install || goto :fel
)

if not exist dist\cli.js (
  echo Bygger AI Office...
  call node esbuild.js || goto :fel
  call npm run build:webview || goto :fel
)

echo Startar AI Office. Oppna adressen som visas nedan i webblasaren.
node dist\cli.js
pause
exit /b 0

:fel
echo.
echo Nagot gick fel. Kopiera texten ovan och skicka den till Claude.
pause
exit /b 1
