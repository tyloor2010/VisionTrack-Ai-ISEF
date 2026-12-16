@echo off
cd /d "%~dp0"
start "" http://localhost:3000
npx --yes serve -s dist -l 3000
pause
