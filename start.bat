@echo off
cd /d "%~dp0"
title Physics Bank

rem ---- locate node: 1) system PATH  2) WorkBuddy bundled runtime ----
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE call :find_bundled
if not defined NODE_EXE goto nonode

rem ---- 启动前只读跑一次数据健康检查（失败不阻断，结果由 server 写 data/_health.json）----
"%NODE_EXE%" agent/wb.mjs health --json >nul 2>&1

"%NODE_EXE%" server.mjs
echo.
pause
exit /b 0

:find_bundled
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if not defined NODE_EXE if exist "%%D\node.exe" set "NODE_EXE=%%D\node.exe"
)
exit /b 0

:nonode
echo.
echo   [x] Node.js not found (need version 18 or newer).
echo       Install Node.js LTS from https://nodejs.org then double-click again.
echo.
pause
exit /b 1
