@echo off
chcp 936 >nul
title 校园网修复 - 需管理员运行
echo 正在修改 DNS 和 MTU ...
echo.
netsh interface ipv4 set dnsservers name="WLAN" source=static address=119.29.29.29 register=primary validate=no
netsh interface ipv4 add dnsservers name="WLAN" address=114.114.114.114 index=2 validate=no
netsh interface ipv4 set subinterface "WLAN" mtu=1350 store=persistent
echo.
echo 完成！当前配置：
netsh interface ipv4 show dnsservers name="WLAN"
netsh interface ipv4 show subinterfaces | findstr WLAN
echo.
echo 若上面 MTU 显示为 1350、DNS 为 119.29.29.29 即成功。
pause