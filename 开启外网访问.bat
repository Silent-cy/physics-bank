@echo off
setlocal
cd /d "%~dp0"
title 题库 - 外网访问

echo [1/2] 检查题库服务...
curl -s -o nul --max-time 3 http://127.0.0.1:8788/api/info
if errorlevel 1 (
  echo       服务没在运行，正在后台启动...
  start "" "%~dp0start-hidden.vbs"
  ping -n 4 127.0.0.1 >nul
) else (
  echo       服务已在运行
)

echo [2/2] 建立外网隧道（首次约 10 秒）...
echo.
echo   =========================================================
echo    关闭这个窗口 = 关闭外网访问
echo    地址每次启动都会变，看下面输出里的 https://xxx.trycloudflare.com
echo    登录账号 cdy，密码在 data\.auth 文件里
echo   =========================================================
echo.
"D:\RJ\cloudflared\cloudflared.exe" tunnel --url http://127.0.0.1:8788 --no-autoupdate
echo.
echo 隧道已停止。
pause
