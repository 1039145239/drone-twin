@echo off
chcp 65001 >nul
title 无人机调度孪生 - MySQL
echo ============================================
echo   正在启动 MySQL 8.0.28
echo   库名: drone_twin    端口: 3306
echo   这个窗口不要关，关了数据库就停了
echo ============================================
echo.
"D:\DSH\tools\mysql-8.0.28-winx64\bin\mysqld.exe" --defaults-file="D:\DSH\tools\mysql-8.0.28-winx64\my.ini" --console
pause
