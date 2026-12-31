@echo off
rem Catfish Chess by xhvsh
rem https://github.com/xhvsh/catfish-chess
setlocal EnableExtensions
cd /d "%~dp0"
title Catfish Chess by xhvsh (keep this window open while playing)
set "CATFISH_URL=http://localhost:8787"

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo Node.js was not found. Install Node.js 22 or newer, then run this file again.
  echo.
  pause
  exit /b 1
)

rem If Catfish is already running, just open the dashboard in the default browser.
node -e "fetch('http://127.0.0.1:8787/api/health').then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})" >nul 2>&1
if not errorlevel 1 (
  echo Catfish is already running - opening %CATFISH_URL%
  start "" "%CATFISH_URL%"
  exit /b 0
)

rem First start: get the chess.js package and Stockfish if they are missing.
if not exist "node_modules\chess.js\package.json" call npm ci --omit=dev --no-audit --no-fund
if not exist "node_modules\chess.js\package.json" goto :nosetup
if not defined STOCKFISH_PATH if not exist "engine\stockfish.exe" node tools\get-stockfish.js
if not defined STOCKFISH_PATH if not exist "engine\stockfish.exe" goto :nosetup

echo Catfish Chess by xhvsh
echo.
echo Starting... the dashboard will open in your browser automatically.
echo Keep this window open while the bot is running. Press Ctrl+C to stop it cleanly.
echo.
set "CATFISH_OPEN=1"

:run
node src/server.js
set "RC=%ERRORLEVEL%"
if "%RC%"=="0" exit /b 0
if "%RC%"=="1" (
  echo.
  echo Catfish stopped with exit code 1.
  pause
  exit /b 1
)
rem Any other code is a crash of Node itself. Start again at once: a running game is lost after
rem 30 seconds without a move, and the bot carries it on by itself. The dashboard is already open.
echo.
echo Catfish crashed with exit code %RC%, starting again...
>>data\crashes.log echo %DATE% %TIME% exit code %RC%
set "CATFISH_OPEN="
ping -n 2 127.0.0.1 >nul
goto run

:nosetup
echo.
echo Setup did not finish. Check your internet connection, then run this file again.
echo.
pause
exit /b 1
