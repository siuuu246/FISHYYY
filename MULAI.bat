@echo off
chcp 65001 >nul
cd /d "%~dp0"
title FISHYYY Smart Pond
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang. Unduh versi LTS di https://nodejs.org lalu jalankan file ini lagi.
  pause & exit /b 1
)
node scripts\check-node.js
if errorlevel 1 ( pause & exit /b 1 )
if not exist node_modules (
  echo Memasang komponen untuk pertama kali ^(butuh internet, sekitar 1 menit^)...
  call npm install --omit=dev
  if errorlevel 1 ( echo Gagal memasang. Cek koneksi internet. & pause & exit /b 1 )
)
node scripts\setup.js
for /f "tokens=2 delims==" %%p in ('findstr /b "PORT=" .env') do set PORT=%%p
start "" node scripts\open-browser.js http://localhost:%PORT%
echo.
echo FISHYYY berjalan. Biarkan jendela ini terbuka. Tutup jendela ^(atau Ctrl+C^) untuk berhenti.
echo.
node --disable-warning=ExperimentalWarning server.js
pause
