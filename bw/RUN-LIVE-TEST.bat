@echo off
cd /d "%~dp0"
where py >nul 2>nul && (py -3 run_live.py) || (python run_live.py)
pause
