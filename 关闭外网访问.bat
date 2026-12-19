@echo off
title 关闭外网访问
taskkill /IM cloudflared.exe /F >nul 2>nul
if errorlevel 1 (
  echo 外网访问本来就没开。
) else (
  echo 已关闭外网访问，本机题库不受影响。
)
ping -n 2 127.0.0.1 >nul
