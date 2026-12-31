@echo off
set "PATH=C:\Program Files\nodejs;%PATH%"
cd /d "%~dp0"

netstat -ano | findstr ":3000 " | findstr "LISTENING" >nul
if %errorlevel%==0 (
    echo Backend Server already running on Port 3000.
) else (
    echo Starting Apna Mistri Backend Server (Port 3000)...
    start "Apna Mistri Backend" cmd /k "cd /d "%~dp0backend" && npm.cmd start"
    timeout /t 2 /nobreak >nul
)

echo Starting Expo Go App...
call "%~dp0node_modules\.bin\expo.cmd" start
