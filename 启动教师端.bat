@echo off
cd /d "%~dp0"
title 数据库 · 单招研习社 · 教师端
echo ============================================================
echo   数据库 · 单招研习社 · 机房局域网版（SQLite）
echo ============================================================
echo.

set "NODE_EXE=%~dp0node\node-v26.15.0-win-x64\node.exe"
if not exist "%NODE_EXE%" (
  echo [错误] 没有找到 node\node-v26.15.0-win-x64\node.exe
  echo 请确认 node 文件夹完整，不要改名。
  pause
  exit /b 1
)

echo 正在启动教师端服务，请不要关闭本窗口...
echo.
"%NODE_EXE%" server.js

echo.
echo 服务已停止，可以关闭本窗口。
pause
