@echo off
rem cs2-mvm-tool: десктоп-окно поверх CS2 (Windows). Сервер запускается само.
rem CS2 запускайте в режиме «Полноэкранный в окне» — поверх эксклюзивного полного экрана окна не видно.
chcp 65001 >nul
cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo Нужен Node.js 20+ ^(только для установки^): https://nodejs.org/
  pause
  exit /b 1
)

if not exist app\node_modules (
  echo Установка зависимостей сервера...
  pushd app
  call npm install --no-audit --no-fund
  popd
)

if not exist desktop\node_modules (
  echo Установка Electron ^(один раз^)...
  pushd desktop
  call npm install --no-audit --no-fund
  popd
)

if not exist "tools\demo-tool\target\release\demo-tool.exe" (
  where cargo >nul 2>nul
  if errorlevel 1 (
    echo [!] demo-tool не собран и Rust не установлен: таймлайн из файла и скины будут недоступны.
  ) else (
    echo Сборка demo-tool ^(один раз, пара минут^)...
    pushd tools\demo-tool
    cargo build --release
    popd
  )
)

cd desktop
call npx electron .
