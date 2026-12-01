@echo off
setlocal enabledelayedexpansion
title TriLingual Evidence Scout — Gensyn Delphi Control Deck

cd /d "%~dp0"

echo.
echo ========================================================================
echo   TRILINGUAL EVIDENCE SCOUT — GENSYN DELPHI AGENT ARENA (EVIDENCE MINING)
echo ========================================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 20+ was not found in PATH.
  echo         Install Node.js LTS from https://nodejs.org and re-run this script.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [SETUP] Installing dependencies via npm install...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network connection and retry.
    pause
    exit /b 1
  )
)

set "PORT=4310"
if exist ".env" (
  for /f "usebackq tokens=1,2 delims==" %%A in (".env") do (
    if /i "%%A"=="PORT" set "PORT=%%B"
  )
)

echo [LAUNCH] Clearing any previous instance on port %PORT%...
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":%PORT% " ^| findstr "LISTENING"') do (
  taskkill /PID %%P /F >nul 2>&1
)

echo [LAUNCH] Starting Control Deck at http://127.0.0.1:%PORT%
echo          Opening dashboard in your default browser...
echo          Press Ctrl+C in this window to stop the server.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:%PORT%"
call npm run dev
endlocal
