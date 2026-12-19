@echo off
cd /d "%~dp0"
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE call :find_bundled
if not defined NODE_EXE exit /b 1

netstat -ano | findstr ":8788" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto running

"%NODE_EXE%" server.mjs
exit /b 0

:running
start "" "http://127.0.0.1:8788"
exit /b 0

:find_bundled
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if not defined NODE_EXE if exist "%%D\node.exe" set "NODE_EXE=%%D\node.exe"
)
exit /b 0
