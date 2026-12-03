@echo off
cd /d "%~dp0"
for /f "tokens=2 delims==" %%k in ('findstr /b "DEVICE_KEY=" .env') do set DEVICE_KEY=%%k
for /f "tokens=2 delims==" %%p in ('findstr /b "PORT=" .env') do set BASE=http://localhost:%%p
echo Simulator mengirim data palsu ke server. Jalankan MULAI.bat dulu. Ctrl+C untuk berhenti.
node simulator.js
pause
