@echo off
rem Nova workbench launcher (ASCII only)
rem Override the node binary with NOVA_NODE_BIN if node is not on PATH.
cd /d %~dp0
set NO_PROXY=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost
set no_proxy=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost
if "%NOVA_NODE_BIN%"=="" (set NODE_BIN=node) else (set NODE_BIN=%NOVA_NODE_BIN%)
"%NODE_BIN%" start.js --no-open
