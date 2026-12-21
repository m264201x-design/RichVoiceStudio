@echo off
chcp 65001 >nul
setlocal
set "PY="

rem Prefer Python 3.13 at home, then Python 3.12 or 3.11 at school.
for %%V in (3.13 3.12 3.11) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>&1
    if not errorlevel 1 set "PY=py -%%V"
  )
)
if not defined PY (
  echo Python 3.11, 3.12, or 3.13 was not found.
  echo Install one of these versions, or check the Python launcher.
  pause
  exit /b 1
)
echo Using %PY%
%PY% -c "import numpy,pyworld" >nul 2>&1
if errorlevel 1 (
  echo Installing PyWORLD and numpy...
  %PY% -m pip install numpy pyworld-prebuilt==0.3.6.post1
  if errorlevel 1 (
    echo Failed to install dependencies.
    pause
    exit /b 1
  )
)
%PY% "%~dp0world_pitch_server.py"
pause
