@echo off
chcp 65001 >nul
set "PY=%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not exist "%PY%" (
  echo Python 3.13 not found at "%PY%"
  pause
  exit /b 1
)
"%PY%" -c "import numpy,pyworld" >nul 2>&1
if errorlevel 1 (
  echo Installing PyWORLD and numpy...
  "%PY%" -m pip install numpy pyworld-prebuilt==0.3.6.post1
  if errorlevel 1 (
    echo Failed to install dependencies.
    pause
    exit /b 1
  )
)
"%PY%" "%~dp0world_pitch_server.py"
pause
