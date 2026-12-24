@echo off
title Chat Puppets
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto install
node -e "process.exit(parseInt(process.versions.node) < 22 ? 1 : 0)"
if errorlevel 1 goto install

node server.js
echo.
echo Chat Puppets has stopped.
pause
exit /b

:install
echo.
echo Chat Puppets needs Node.js 22 or newer, which is free.
echo.
where winget >nul 2>nul
if errorlevel 1 goto manual
choice /m "Install it now"
if errorlevel 2 goto manual
winget install --id OpenJS.NodeJS.LTS -e
echo.
echo When the install finishes, close this window and open start.bat again.
pause
exit /b

:manual
echo Download it from https://nodejs.org, install it, then open start.bat again.
pause
exit /b
