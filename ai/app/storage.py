"""Persistance locale du service IA (SQLite) : réglages, journal, événements.

Le backend Node reste la base de référence des matchs, des paris et des
soldes. Ici on ne conserve que ce qui est propre au service : sa configuration,
ses actions (audit lisible dans Gestion WinnerLife), les événements détectés
dans la source et quelques horodatages de travail (dernier scan, matchs vus
terminés…).
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MAX_HISTORY_ROWS = 5000


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("1", "true", "oui", "yes"):
            return True
        if lowered in ("0", "false", "non", "no"):
            return False
    return None


class AiStorage:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._connection = sqlite3.connect(
            str(self.path), check_same_thread=False, timeout=10
        )
        self._connection.row_factory = sqlite3.Row
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self._connection.executescript(
                """
                create table if not exists kv (
                  key text primary key,
                  value text not null,
                  updated_at text not null
                );
                create table if not exists actions (
                  id integer primary key autoincrement,
                  at text not null,
                  action text not null,
                  status text not null,
                  match_key text,
                  external_id text,
                  league text,
                  message text not null,
                  details text
                );
                create index if not exists actions_at_idx on actions (at desc);
                create table if not exists events (
                  id integer primary key autoincrement,
                  at text not null,
                  event text not null,
                  match_key text,
                  external_id text,
                  league text,
                  home_team text,
                  away_team text,
                  detail text,
                  details text
                );
                create index if not exists events_at_idx on events (at desc);
                """
            )
            self._connection.commit()

    def close(self) -> None:
        with self._lock:
            self._connection.close()

    # --- Clé/valeur -------------------------------------------------------

    def get_kv(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._connection.execute(
                "select value from kv where key = ?", (key,)
            ).fetchone()
        if not row:
            return default
        try:
            return json.loads(row["value"])
        except ValueError:
            return default

    def set_kv(self, key: str, value: Any) -> None:
        encoded = json.dumps(value, ensure_ascii=False)
        with self._lock:
            self._connection.execute(
                """
                insert into kv (key, value, updated_at) values (?, ?, ?)
                on conflict(key) do update
                  set value = excluded.value, updated_at = excluded.updated_at
                """,
                (key, encoded, _now_iso()),
            )
            self._connection.commit()

    def delete_kv(self, key: str) -> None:
        with self._lock:
            self._connection.execute("delete from kv where key = ?", (key,))
            self._connection.commit()

    # --- Configuration ----------------------------------------------------

    def load_config(self) -> dict[str, Any] | None:
        return self.get_kv("config")

    def save_config(self, payload: dict[str, Any]) -> None:
        self.set_kv("config", payload)

    # --- Journal des actions ---------------------------------------------

    def log_action(
        self,
        action: str,
        status: str,
        message: str,
        *,
        match_key: str | None = None,
        external_id: str | None = None,
        league: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> int:
        with self._lock:
            cursor = self._connection.execute(
                """
                insert into actions
                  (at, action, status, match_key, external_id, league, message, details)
                values (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    _now_iso(),
                    action,
                    status,
                    match_key,
                    external_id,
                    league,
                    message[:500],
                    json.dumps(details, ensure_ascii=False) if details else None,
                ),
            )
            self._prune("actions")
            self._connection.commit()
            return int(cursor.lastrowid)

    def list_actions(
        self,
        *,
        limit: int = 50,
        action: str | None = None,
        success: Any = None,
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit or 50), 200))
        clauses: list[str] = []
        params: list[Any] = []
        if action:
            clauses.append("action = ?")
            params.append(str(action))
        wanted = _parse_bool(success)
        if wanted is True:
            clauses.append("status = 'ok'")
        elif wanted is False:
            clauses.append("status in ('error', 'skipped')")
        where = f"where {' and '.join(clauses)}" if clauses else ""
        with self._lock:
            rows = self._connection.execute(
                f"select * from actions {where} order by id desc limit ?",
                (*params, limit),
            ).fetchall()
            total_row = self._connection.execute(
                f"select count(*) as total from actions {where}", params
            ).fetchone()
        return {
            "success": True,
            "actions": [self._action_row(row) for row in rows],
            "total": int(total_row["total"]) if total_row else 0,
        }

    @staticmethod
    def _action_row(row: sqlite3.Row) -> dict[str, Any]:
        details = None
        if row["details"]:
            try:
                details = json.loads(row["details"])
            except ValueError:
                details = None
        return {
            "id": row["id"],
            "at": row["at"],
            "action": row["action"],
            "status": row["status"],
            "success": row["status"] == "ok",
            "matchKey": row["match_key"],
            "externalId": row["external_id"],
            "league": row["league"],
            "message": row["message"],
            "details": details,
        }

    # --- Événements détectés dans la source ------------------------------

    def log_event(
        self,
        event: str,
        message: str,
        *,
        match_key: str | None = None,
        external_id: str | None = None,
        league: str | None = None,
        home_team: str | None = None,
        away_team: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> int:
        with self._lock:
            cursor = self._connection.execute(
                """
                insert into events
                  (at, event, match_key, external_id, league, home_team,
                   away_team, detail, details)
                values (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    _now_iso(),
                    event,
                    match_key,
                    external_id,
                    league,
                    home_team,
                    away_team,
                    message[:500],
                    json.dumps(details, ensure_ascii=False) if details else None,
                ),
            )
            self._prune("events")
            self._connection.commit()
            return int(cursor.lastrowid)

    def list_events(self, *, limit: int = 50) -> dict[str, Any]:
        limit = max(1, min(int(limit or 50), 200))
        with self._lock:
            rows = self._connection.execute(
                "select * from events order by id desc limit ?", (limit,)
            ).fetchall()
            total_row = self._connection.execute(
                "select count(*) as total from events"
            ).fetchone()
        events = []
        for row in rows:
            details = None
            if row["details"]:
                try:
                    details = json.loads(row["details"])
                except ValueError:
                    details = None
            events.append(
                {
                    "id": row["id"],
                    "at": row["at"],
                    "event": row["event"],
                    "matchKey": row["match_key"],
                    "externalId": row["external_id"],
                    "league": row["league"],
                    "homeTeam": row["home_team"],
                    "awayTeam": row["away_team"],
                    "message": row["detail"],
                    "details": details,
                }
            )
        return {
            "success": True,
            "events": events,
            "total": int(total_row["total"]) if total_row else 0,
        }

    # --- Entretien --------------------------------------------------------

    def _prune(self, table: str) -> None:
        self._connection.execute(
            f"""
            delete from {table}
             where id <= (
               select id from {table} order by id desc limit 1 offset ?
             )
            """,
            (MAX_HISTORY_ROWS,),
        )
