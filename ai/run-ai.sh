#!/usr/bin/env bash
# Démarre le service IA autonome WinnerLife (FastAPI + uvicorn).
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x ".venv/bin/python" ]; then
  echo "[IA] Création de l'environnement Python..."
  python3 -m venv .venv
  .venv/bin/python -m pip install --upgrade pip
  .venv/bin/python -m pip install -r requirements.txt
fi

if [ ! -f ".env" ]; then
  echo "[IA] Copie de .env.example vers .env — renseignez AI_SERVICE_TOKEN et ADMIN_TOKEN."
  cp .env.example .env
fi

PORT="${AI_PORT:-8010}"
echo "[IA] Démarrage du service autonome sur http://127.0.0.1:${PORT}"
exec .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port "${PORT}" --env-file .env
