@echo off
cd /d "%~dp0"
node src\cli.mjs serve --demo --open
pause
