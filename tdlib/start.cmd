@echo off
setlocal
title WOS staging - private Telegram terminal
pushd "%~dp0.." || exit /b 1
set "tdPython=.wrangler\tdlib-venv\Scripts\python.exe"
if exist "%tdPython%" goto check_package
python -m venv .wrangler\tdlib-venv || goto failed

:check_package
for /f "usebackq eol=# tokens=1,2 delims==" %%P in ("tdlib\requirements.txt") do (
  "%tdPython%" -I -c "from importlib.metadata import version; import sys; sys.exit(version(sys.argv[1]) != sys.argv[2])" "%%P" "%%Q" >nul 2>nul
  if errorlevel 1 goto install
)
goto ready

:install
"%tdPython%" -m pip --isolated --disable-pip-version-check install --index-url https://pypi.org/simple --no-deps --only-binary=:all: -r tdlib\requirements.txt || goto failed

:ready
if "%~1"=="" goto sign_in
"%tdPython%" -E -s -B tdlib\listener.py %*
exit /b %errorlevel%

:sign_in
echo Telegram sign-in and channel selection only. Nothing is sent to staging in this mode.
echo Type private values in this window. Hidden input will not show any characters.
"%tdPython%" -E -s -B tdlib\listener.py channels
if errorlevel 1 goto failed
echo Sign-in finished. Keep the numeric ID of your test channel for the pilot.
pause
exit /b 0

:failed
echo Setup or sign-in did not finish. See the diagnostic above. You can reopen this window to retry.
if "%~1"=="" pause
exit /b 1
