@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies (one time)...
  call npm install --no-fund --no-audit
)
echo Starting Hotel Management System...
echo Open http://localhost:5000 in your browser.
node server.js
pause