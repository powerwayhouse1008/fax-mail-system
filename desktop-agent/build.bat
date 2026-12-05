@echo off
rem --onedir keeps the Python runtime next to the exe. --onefile extracts it to
rem %TEMP%\_MEIxxxx, which Windows cleanup can delete while the agent keeps running.
if not exist .venv\Scripts\python.exe python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
.venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --onedir --name FaxMailAgent --distpath dist --workpath build agent.py
echo Built dist\FaxMailAgent\FaxMailAgent.exe
