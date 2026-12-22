@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [IA] Creation de l'environnement Python...
  python -m venv .venv || exit /b 1
  ".venv\Scripts\python.exe" -m pip install --upgrade pip || exit /b 1
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt || exit /b 1
)

if not exist ".env" (
  echo [IA] Copie de .env.example vers .env - renseignez AI_SERVICE_TOKEN et ADMIN_TOKEN.
  copy ".env.example" ".env" >nul
)

if "%AI_PORT%"=="" set "AI_PORT=8010"

echo [IA] Demarrage du service autonome sur http://127.0.0.1:%AI_PORT%
".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port %AI_PORT% --env-file .env
