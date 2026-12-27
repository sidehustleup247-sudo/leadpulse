@echo off
title LeadPulse Server (Node.js + TypeScript)
cd /d "%~dp0"

if not exist "node_modules" (
  echo Installing LeadPulse dependencies...
  call npm.cmd install
)

if not exist "server\dist\index.js" (
  echo Building LeadPulse TypeScript backend...
  call npm.cmd run build
)

echo Starting LeadPulse at http://127.0.0.1:8080/ ...
start "" http://127.0.0.1:8080/
call npm.cmd run start
pause
