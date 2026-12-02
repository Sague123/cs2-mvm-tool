@echo off
rem cs2-mvm-tool: запуск сервера и интерфейса (Windows)
chcp 65001 >nul
cd /d "%~dp0app"

where node >nul 2>nul
if errorlevel 1 (
  echo Нужен Node.js 20+: https://nodejs.org/
  pause
  exit /b 1
)

if not exist node_modules (
  echo Установка зависимостей...
  call npm install --no-audit --no-fund
)

if not exist "..\tools\demo-tool\target\release\demo-tool.exe" (
  where cargo >nul 2>nul
  if errorlevel 1 (
    echo [!] demo-tool не собран и Rust не установлен: таймлайн из файла и скины будут недоступны.
    echo     Установить Rust: https://rustup.rs/  затем запустить start.bat снова.
  ) else (
    echo Сборка demo-tool ^(один раз, пара минут^)...
    pushd "..\tools\demo-tool"
    cargo build --release
    popd
  )
)

start "" http://127.0.0.1:31337
node server.js
pause
