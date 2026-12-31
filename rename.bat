  @echo off
setlocal
cd /d "%~dp0"

set "TARGET=%~1"
if "%TARGET%"=="" (
  if exist "%~dp0images\" (
    echo Default folder detected: %~dp0images
    set /p "TARGET=Press Enter to use it, or drag/paste another folder path: "
    if "%TARGET%"=="" set "TARGET=%~dp0images"
  ) else (
    set /p "TARGET=Drag and drop your images folder here (or paste path), then press Enter: "
  )
)

rem Strip surrounding quotes if user pasted or dragged a path
set "TARGET=%TARGET:"=%"

if "%TARGET%"=="" (
  echo No folder provided. Exiting.
  pause
  exit /b 1
)

where python >nul 2>nul
if %errorlevel%==0 (
  python "%~dp0scripts\rename_images.py" "%TARGET%"
) else (
  py "%~dp0scripts\rename_images.py" "%TARGET%"
)

echo.
pause
