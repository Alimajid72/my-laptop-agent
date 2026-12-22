@echo off
title My Laptop Agent
cd /d "%~dp0"

rem Make sure Node.js can be found
set "PATH=C:\Program Files\nodejs;%PATH%"

rem First run only: install the packages
if not exist node_modules (
  echo Installing packages, please wait...
  call npm install
)

if not exist .env (
  echo.
  echo The .env file is missing. Copy .env.example to .env and add your Gemini API key.
  pause
  exit /b
)

rem If an older copy of the agent is still running on port 4000, stop it, so the new version can start
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } | Where-Object { $_.ProcessName -eq 'node' } | ForEach-Object { Write-Host 'Stopping the older agent that was still running...'; Stop-Process -Id $_.Id -Force; Start-Sleep -Seconds 1 }"

rem Close old windows of this start.bat that still wait at "Press any key" (they keep the folder busy)
powershell -NoProfile -Command "$me = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $PID)).ParentProcessId; $bat = '%~f0'.ToLower(); Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | Where-Object { $_.ProcessId -ne $me -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($bat) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"

rem Open the agent page in the browser after the server has started
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:4000'"

echo My Laptop Agent is starting at http://localhost:4000
echo Close this window to stop the agent.
echo.
call npm start
pause
