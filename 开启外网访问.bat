@echo off
setlocal
cd /d "%~dp0"
title 物理题库 - 外网访问

rem 查找 cloudflared.exe：1) 环境变量 CLOUDFLARED  2) 本目录  3) PATH  4) 作者机器路径
set "CF="
if defined CLOUDFLARED if exist "%CLOUDFLARED%" set "CF=%CLOUDFLARED%"
if not defined CF if exist "%~dp0cloudflared.exe" set "CF=%~dp0cloudflared.exe"
if not defined CF for /f "delims=" %%I in ('where cloudflared 2^>nul') do if not defined CF set "CF=%%I"
if not defined CF if exist "D:\RJ\cloudflared\cloudflared.exe" set "CF=D:\RJ\cloudflared\cloudflared.exe"
if not defined CF (
  echo [x] 未找到 cloudflared.exe。请到 Cloudflare 官网下载 cloudflared（Windows 版）后：
  echo     - 把 cloudflared.exe 放到本目录，或加入 PATH，或设环境变量 CLOUDFLARED 指向它；然后重试。
  pause
  exit /b 1
)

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
echo    登录账号与密码见 data\.auth 文件（格式 账号:密码）
echo    隧道经 Cloudflare 转发，只给自己临时用，别外传地址
echo   =========================================================
echo.
"%CF%" tunnel --url http://127.0.0.1:8788 --no-autoupdate
echo.
echo 隧道已停止。
pause
