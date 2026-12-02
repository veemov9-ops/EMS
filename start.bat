@echo off
title EMS server - keep this window open
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python is not installed. Install Python 3.8 or newer from python.org, then try again.
  pause
  exit /b 1
)
python server\server.py %*
pause
