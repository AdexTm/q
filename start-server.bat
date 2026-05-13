@echo off
setlocal EnableExtensions

cd /d "%~dp0"

echo.
echo === Myasorubka server launcher ===
echo Project folder: %CD%
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found.
  echo Install Node.js from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)

if not exist "package.json" (
  echo package.json was not found. Run this file from the project folder.
  pause
  exit /b 1
)

if not exist "node_modules\socket.io\package.json" (
  echo Installing dependencies...
  call npm.cmd install
  if errorlevel 1 (
    echo Dependency installation failed.
    pause
    exit /b 1
  )
)

set "PORT=%~1"
if "%PORT%"=="" if not "%MYASORUBKA_PORT%"=="" set "PORT=%MYASORUBKA_PORT%"
if "%PORT%"=="" set "PORT=3000"

:CHECK_PORT
powershell -NoProfile -ExecutionPolicy Bypass -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }" >nul 2>nul
if errorlevel 1 (
  echo Port %PORT% is busy. Trying next port...
  set /a PORT+=1
  goto CHECK_PORT
)

set "PORT=%PORT%"

echo.
echo Server address on this computer:
echo   http://localhost:%PORT%
echo.
echo Addresses for other devices in the same local network:
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Sort-Object InterfaceMetric | Select-Object -ExpandProperty IPAddress); if ($ips.Count -eq 0) { '  No local network address found.' } else { foreach ($ip in $ips) { '  http://' + $ip + ':%PORT%' } }"
echo.
echo Close this window or press Ctrl+C to stop the server.
echo.

start "" "http://localhost:%PORT%"
node server.js

pause
