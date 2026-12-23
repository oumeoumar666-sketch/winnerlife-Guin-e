@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  if exist "..\ai\.venv\Scripts\python.exe" (
    echo [Paiements] Reutilisation de l'environnement Python de l'IA.
  ) else (
    echo [Paiements] Creation de l'environnement Python...
    python -m venv .venv || exit /b 1
    ".venv\Scripts\python.exe" -m pip install --upgrade pip || exit /b 1
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt || exit /b 1
  )
)

if not exist ".env" (
  echo [Paiements] Copie de .env.example vers .env - renseignez PAYMENTS_SERVICE_TOKEN.
  copy ".env.example" ".env" >nul
)

if "%PAYMENTS_PORT%"=="" set "PAYMENTS_PORT=8020"
set "PYTHON_EXE=.venv\Scripts\python.exe"
if not exist "%PYTHON_EXE%" set "PYTHON_EXE=..\ai\.venv\Scripts\python.exe"

echo [Paiements] Demarrage du service sur http://127.0.0.1:%PAYMENTS_PORT%
"%PYTHON_EXE%" -m uvicorn app.main:app --host 127.0.0.1 --port %PAYMENTS_PORT% --env-file .env
