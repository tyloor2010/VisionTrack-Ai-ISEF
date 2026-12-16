@echo off
cd /d "%~dp0"
start "" "http://localhost:3000"
npx vite preview --port 3000 --host
