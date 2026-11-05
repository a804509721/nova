@echo off
rem ============================================================
rem Nova - Windows one-click deploy (clean machine)
rem Prereq: Node.js >= 18 and Python 3.10+ on PATH
rem Usage: scripts\deploy.cmd          (install and start)
rem        scripts\deploy.cmd check    (env check only, no start)
rem ============================================================
setlocal
cd /d "%~dp0.."

echo [1/4] checking environment
where node >nul 2>nul || (echo   [x] node not found, install Node.js ^>= 18 first & exit /b 1)
where python >nul 2>nul || (echo   [x] python not found, install Python 3.10+ first & exit /b 1)
for /f "delims=" %%v in ('node -v') do echo   node %%v
for /f "delims=" %%v in ('python --version') do echo   %%v

echo [2/4] installing shell dependencies
call npm install --no-fund --no-audit || exit /b 1

if "%1"=="check" (
  echo [check] environment OK. Kernel install and start skipped.
  echo [check] Note: npm run kernel:install starts the server too, so it
  echo [check] must run when port 53888 is free. See docs/DEPLOY.md.
  exit /b 0
)

echo [3/4] installing kernel (first run creates venv + pip install -e, then starts)
call npm run kernel:install

