@echo off
chcp 65001 >nul
title 无人机调度孪生 - MySQL
echo ============================================
echo   正在启动 MySQL 8.0.28
echo   库名: drone_twin    端口: 3306
echo   这个窗口不要关，关了数据库就停了
echo ============================================
echo.

set "MYSQLD="
set "MYINI="
set "MYSQLROOT="

if exist "%~dp0tools\mysql-8.0.28-winx64\bin\mysqld.exe" (
  set "MYSQLROOT=%~dp0tools\mysql-8.0.28-winx64"
  set "MYSQLD=%~dp0tools\mysql-8.0.28-winx64\bin\mysqld.exe"
  if exist "%~dp0tools\mysql-8.0.28-winx64\my.ini" set "MYINI=%~dp0tools\mysql-8.0.28-winx64\my.ini"
) else if exist "%~dp0..\tools\mysql-8.0.28-winx64\bin\mysqld.exe" (
  set "MYSQLROOT=%~dp0..\tools\mysql-8.0.28-winx64"
  set "MYSQLD=%~dp0..\tools\mysql-8.0.28-winx64\bin\mysqld.exe"
  if exist "%~dp0..\tools\mysql-8.0.28-winx64\my.ini" set "MYINI=%~dp0..\tools\mysql-8.0.28-winx64\my.ini"
)

if "%MYSQLD%"=="" (
  where mysqld.exe >nul 2>nul
  if errorlevel 1 (
    echo [错误] 未找到 mysqld.exe，请检查 tools\mysql-8.0.28-winx64 或系统 PATH
    pause
    exit /b 1
  )
  mysqld.exe --console
) else if "%MYINI%"=="" (
  "%MYSQLD%" --basedir="%MYSQLROOT%" --datadir="%MYSQLROOT%\data" --console
) else (
  "%MYSQLD%" --defaults-file="%MYINI%" --basedir="%MYSQLROOT%" --datadir="%MYSQLROOT%\data" --console
)
pause
