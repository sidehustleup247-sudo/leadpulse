@echo off
title LeadPulse Local Server
echo Starting LeadPulse at http://127.0.0.1:8080/ ...
start "" http://127.0.0.1:8080/
powershell -NoLogo -ExecutionPolicy Bypass -File "%~dp0server.ps1" -Port 8080
pause
