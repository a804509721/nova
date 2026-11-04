@echo off
rem Nova workbench launcher (ASCII only)
cd /d D:\aiworkspace\nova
set NO_PROXY=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost
set no_proxy=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost
"C:\Users\80450\.workbuddy\binaries\node\versions\22.12.0\node.exe" start.js --no-open
