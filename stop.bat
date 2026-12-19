@echo off
set "FOUND="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":8788" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%P >nul 2>nul
  set "FOUND=1"
)
if not defined FOUND exit /b 1
exit /b 0
