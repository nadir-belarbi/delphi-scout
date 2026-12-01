@echo off
title TriLingual Evidence Scout — Catalyst-Clock Sniper Autopilot
cd /d "%~dp0"
echo ========================================================================
echo   TRILINGUAL EVIDENCE SCOUT — CATALYST-CLOCK SNIPER AUTOPILOT (LIVE)
echo   Primary-Source CSV Adapters + Odds-Velocity + Crowding Gate + EV_nats
echo   Press Ctrl+C at any time to stop cleanly.
echo ========================================================================
if not exist "dist\cli.js" (
  echo Building TypeScript first...
  call npm run build
)
node dist/cli.js autopilot --live --interval 15 --max-per-cycle 2
pause
