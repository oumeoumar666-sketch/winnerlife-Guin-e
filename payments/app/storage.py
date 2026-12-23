"""Persistance SQLite du service d'agrégation de paiements.

Le backend Node garde la vérité comptable (soldes et table `transactions`).
Ici on conserve les intentions de paiement, les événements de passerelle, les
webhooks reçus, les tentatives de rappel vers le backend et l'historique des
rapprochements. Le fichier vit sur le disque persistant Render.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MAX_EVENTS = 5000
MAX_WEBHOOKS = 5000

INTENT_COLUMNS = {
    "provider_ref",
    "provider_token",
    "status",
    "failure_code",
    "failure_message",
    "instructions_json",
    "payment_url",
    "metadata_json",
    "callback_status",
    "callback_attempts",
    "callback_next_attempt_at",
    "callback_last_error",
    "callback_delivered_at",
    "updated_at",
    "expires_at",
    "completed_at",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _loads(value: str | None, fallback: Any) -> Any:
    if not value:
        return fallback
    try:
        decoded = json.loads(value)
    except (TypeError, ValueError):
        return fallback
    return decoded if isinstance(decoded, type(fallback)) else fallback


def _decode_intent(row: sqlite3.Row) -> dict[str, Any]:
    data = dict(row)
    data["instructions"] = _loads(data.pop("instructions_json", None), [])
    data["metadata"] = _loads(data.pop("metadata_json", None), {})
    return data


class PaymentStorage:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        if str(self.path) != ":memory:":
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(
            str(self.path) if str(self.path) != ":memory:" else ":memory:",
            check_same_thread=False,
            timeout=15.0,
        )
        self._db.row_factory = sqlite3.Row
        self._db.execute("pragma journal_mode = wal")
        self._db.execute("pragma synchronous = normal")
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self._db.executescript(
                """
                create table if not exists payment_intents (
                  id text primary key,
                  reference text not null unique,
                  kind text not null check (kind in ('deposit', 'withdrawal')),
                  transaction_id text not null unique,
                  user_id text not null,
                  amount_gnf integer not null check (amount_gnf > 0),
                  currency text not null default 'GNF',
                  phone_number text,
                  operator text,
                  provider text not null,
                  provider_ref text,
                  provider_token text,
                  status text not null,
                  failure_code text,
                  failure_message text,
                  instructions_json text,
                  payment_url text,
                  metadata_json text,
                  callback_status text not null default 'none',
                  callback_attempts integer not null default 0,
                  callback_next_attempt_at text,
                  callback_last_error text,
                  callback_delivered_at text,
                  created_at text not null,
                  updated_at text not null,
                  expires_at text,
                  completed_at text
                );

                create index if not exists payment_intents_status_idx
                  on payment_intents (status, updated_at);
                create index if not exists payment_intents_kind_idx
                  on payment_intents (kind, created_at desc);
                create index if not exists payment_intents_callback_idx
                  on payment_intents (callback_status, callback_next_attempt_at);

                create table if not exists payment_events (
                  id integer primary key autoincrement,
                  intent_id text not null,
                  event_type text not null,
                  message text,
                  data_json text,
                  created_at text not null
                );
                create index if not exists payment_events_intent_idx
                  on payment_events (intent_id, id desc);

                create table if not exists webhook_events (
                  id integer primary key autoincrement,
                  provider text not null,
                  event_key text not null,
                  received_at text not null,
                  signature_valid integer not null default 0,
                  payload_json text,
                  result text,
                  intent_id text,
                  unique (provider, event_key)
                );

                create table if not exists reconciliation_runs (
                  id text primary key,
                  started_at text not null,
                  finished_at text,
                  checked integer not null default 0,
                  updated integer not null default 0,
                  manual_review integer not null default 0,
                  errors integer not null default 0,
                  details_json text
                );
                """
            )
            self._db.commit()

    # --- Intentions --------------------------------------------------------

    def create_intent(self, intent: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        columns = [
            "id",
            "reference",
            "kind",
            "transaction_id",
            "user_id",
            "amount_gnf",
            "currency",
            "phone_number",
            "operator",
            "provider",
            "provider_ref",
            "provider_token",
            "status",
            "failure_code",
            "failure_message",
            "instructions_json",
            "payment_url",
            "metadata_json",
            "callback_status",
            "callback_attempts",
            "callback_next_attempt_at",
            "callback_last_error",
            "callback_delivered_at",
            "created_at",
            "updated_at",
            "expires_at",
            "completed_at",
        ]
        values = {
            "id": intent["id"],
            "reference": intent["reference"],
            "kind": intent["kind"],
            "transaction_id": intent["transaction_id"],
            "user_id": intent["user_id"],
            "amount_gnf": int(intent["amount_gnf"]),
            "currency": intent.get("currency", "GNF"),
            "phone_number": intent.get("phone_number"),
            "operator": intent.get("operator"),
            "provider": intent["provider"],
            "provider_ref": intent.get("provider_ref"),
            "provider_token": intent.get("provider_token"),
            "status": intent["status"],
            "failure_code": intent.get("failure_code"),
            "failure_message": intent.get("failure_message"),
            "instructions_json": _dumps(intent.get("instructions") or []),
            "payment_url": intent.get("payment_url"),
            "metadata_json": _dumps(intent.get("metadata") or {}),
            "callback_status": intent.get("callback_status") or "none",
            "callback_attempts": int(intent.get("callback_attempts") or 0),
            "callback_next_attempt_at": intent.get("callback_next_attempt_at"),
            "callback_last_error": intent.get("callback_last_error"),
            "callback_delivered_at": intent.get("callback_delivered_at"),
            "created_at": intent["created_at"],
            "updated_at": intent.get("updated_at") or intent["created_at"],
            "expires_at": intent.get("expires_at"),
            "completed_at": intent.get("completed_at"),
        }
        with self._lock:
            try:
                placeholders = ", ".join("?" for _ in columns)
                self._db.execute(
                    f"insert into payment_intents ({', '.join(columns)}) values ({placeholders})",
                    [values[column] for column in columns],
                )
                self._db.commit()
                return self.get_intent(intent["id"]) or values, True
            except sqlite3.IntegrityError:
                self._db.rollback()
                existing = self.get_intent_by_transaction(intent["transaction_id"])
                if existing is not None:
                    return existing, False
                raise

    def get_intent(self, intent_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "select * from payment_intents where id = ?", (intent_id,)
            ).fetchone()
        return _decode_intent(row) if row else None

    def get_intent_by_reference(self, reference: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "select * from payment_intents where reference = ?", (reference,)
            ).fetchone()
        return _decode_intent(row) if row else None

    def get_intent_by_transaction(self, transaction_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "select * from payment_intents where transaction_id = ?",
                (transaction_id,),
            ).fetchone()
        return _decode_intent(row) if row else None

    def update_intent(self, intent_id: str, **fields: Any) -> dict[str, Any] | None:
        updates: dict[str, Any] = {}
        for key, value in fields.items():
            if key == "instructions":
                updates["instructions_json"] = _dumps(value or [])
            elif key == "metadata":
                updates["metadata_json"] = _dumps(value or {})
            elif key in INTENT_COLUMNS:
                updates[key] = value
        if "updated_at" not in updates:
            updates["updated_at"] = _now_iso()
        if not updates:
            return self.get_intent(intent_id)
        assignments = ", ".join(f"{column} = ?" for column in updates)
        params = list(updates.values()) + [intent_id]
        with self._lock:
            self._db.execute(
                f"update payment_intents set {assignments} where id = ?", params
            )
            self._db.commit()
        return self.get_intent(intent_id)

    def list_intents(
        self,
        *,
        kind: str | None = None,
        status: str | None = None,
        callback_status: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> dict[str, Any]:
        where: list[str] = []
        params: list[Any] = []
        if kind:
            where.append("kind = ?")
            params.append(kind)
        if status:
            where.append("status = ?")
            params.append(status)
        if callback_status:
            where.append("callback_status = ?")
            params.append(callback_status)
        clause = f" where {' and '.join(where)}" if where else ""
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))
        with self._lock:
            total_row = self._db.execute(
                f"select count(*) as total from payment_intents{clause}", params
            ).fetchone()
            rows = self._db.execute(
                f"select * from payment_intents{clause} "
                "order by created_at desc, id desc limit ? offset ?",
                params + [limit, offset],
            ).fetchall()
        return {
            "intents": [_decode_intent(row) for row in rows],
            "total": int(total_row["total"]) if total_row else 0,
            "limit": limit,
            "offset": offset,
        }

    # --- Événements d'une intention ---------------------------------------

    def add_event(
        self,
        intent_id: str,
        event_type: str,
        message: str | None = None,
        data: dict[str, Any] | None = None,
    ) -> int:
        with self._lock:
            cursor = self._db.execute(
                "insert into payment_events (intent_id, event_type, message, data_json, created_at) "
                "values (?, ?, ?, ?, ?)",
                (intent_id, event_type, message, _dumps(data or {}), _now_iso()),
            )
            self._db.commit()
            return int(cursor.lastrowid)

    def list_events(self, intent_id: str, limit: int = 100) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._db.execute(
                "select * from payment_events where intent_id = ? order by id desc limit ?",
                (intent_id, limit),
            ).fetchall()
        events: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            item["data"] = _loads(item.pop("data_json", None), {})
            events.append(item)
        return events

    # --- Webhooks ----------------------------------------------------------

    def record_webhook(
        self,
        provider: str,
        event_key: str,
        payload: dict[str, Any],
        *,
        signature_valid: bool,
        result: str = "received",
        intent_id: str | None = None,
    ) -> bool:
        """Enregistre un webhook. Retourne False s'il a déjà été traité."""
        with self._lock:
            try:
                self._db.execute(
                    "insert into webhook_events "
                    "(provider, event_key, received_at, signature_valid, payload_json, result, intent_id) "
                    "values (?, ?, ?, ?, ?, ?, ?)",
                    (
                        provider,
                        event_key,
                        _now_iso(),
                        1 if signature_valid else 0,
                        _dumps(payload),
                        result,
                        intent_id,
                    ),
                )
                self._db.commit()
                return True
            except sqlite3.IntegrityError:
                self._db.rollback()
                return False

    def update_webhook(
        self, provider: str, event_key: str, *, result: str, intent_id: str | None = None
    ) -> None:
        with self._lock:
            if intent_id:
                self._db.execute(
                    "update webhook_events set result = ?, intent_id = ? "
                    "where provider = ? and event_key = ?",
                    (result, intent_id, provider, event_key),
                )
            else:
                self._db.execute(
                    "update webhook_events set result = ? "
                    "where provider = ? and event_key = ?",
                    (result, provider, event_key),
                )
            self._db.commit()

    # --- Files de travail --------------------------------------------------

    def due_callbacks(self, now_iso: str, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "select * from payment_intents "
                "where callback_status = 'pending' "
                "and (callback_next_attempt_at is null or callback_next_attempt_at <= ?) "
                "order by callback_next_attempt_at asc, updated_at asc limit ?",
                (now_iso, limit),
            ).fetchall()
        return [_decode_intent(row) for row in rows]

    def pending_for_reconcile(self, cutoff_iso: str, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "select * from payment_intents "
                "where status in ('initiated', 'pending', 'processing') "
                "and updated_at <= ? order by updated_at asc limit ?",
                (cutoff_iso, limit),
            ).fetchall()
        return [_decode_intent(row) for row in rows]

    def expired_deposits(self, now_iso: str, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "select * from payment_intents "
                "where kind = 'deposit' and status in ('initiated', 'pending') "
                "and expires_at is not null and expires_at <= ? "
                "order by expires_at asc limit ?",
                (now_iso, limit),
            ).fetchall()
        return [_decode_intent(row) for row in rows]

    # --- Statistiques ------------------------------------------------------

    def counts(self) -> dict[str, Any]:
        with self._lock:
            status_rows = self._db.execute(
                "select status, count(*) as count, coalesce(sum(amount_gnf), 0) as total "
                "from payment_intents group by status"
            ).fetchall()
            kind_rows = self._db.execute(
                "select kind, count(*) as count, coalesce(sum(amount_gnf), 0) as total "
                "from payment_intents group by kind"
            ).fetchall()
            callbacks = self._db.execute(
                "select callback_status, count(*) as count from payment_intents "
                "where callback_status <> 'none' group by callback_status"
            ).fetchall()
            webhooks = self._db.execute(
                "select count(*) as total, "
                "coalesce(sum(case when signature_valid = 0 then 1 else 0 end), 0) as invalid "
                "from webhook_events"
            ).fetchone()
        return {
            "byStatus": {
                row["status"]: {
                    "count": int(row["count"]),
                    "amountGNF": int(row["total"] or 0),
                }
                for row in status_rows
            },
            "byKind": {
                row["kind"]: {
                    "count": int(row["count"]),
                    "amountGNF": int(row["total"] or 0),
                }
                for row in kind_rows
            },
            "callbacks": {
                row["callback_status"]: int(row["count"]) for row in callbacks
            },
            "webhooks": {
                "total": int(webhooks["total"]) if webhooks else 0,
                "invalid": int(webhooks["invalid"]) if webhooks else 0,
            },
        }

    # --- Rapprochements ----------------------------------------------------

    def create_reconciliation_run(self, run_id: str, started_at: str) -> None:
        with self._lock:
            self._db.execute(
                "insert into reconciliation_runs (id, started_at) values (?, ?)",
                (run_id, started_at),
            )
            self._db.commit()

    def finish_reconciliation_run(
        self,
        run_id: str,
        *,
        finished_at: str,
        checked: int,
        updated: int,
        manual_review: int,
        errors: int,
        details: list[dict[str, Any]],
    ) -> None:
        with self._lock:
            self._db.execute(
                "update reconciliation_runs set finished_at = ?, checked = ?, updated = ?, "
                "manual_review = ?, errors = ?, details_json = ? where id = ?",
                (
                    finished_at,
                    checked,
                    updated,
                    manual_review,
                    errors,
                    _dumps(details),
                    run_id,
                ),
            )
            self._db.commit()

    def list_reconciliation_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 100))
        with self._lock:
            rows = self._db.execute(
                "select * from reconciliation_runs order by started_at desc limit ?",
                (limit,),
            ).fetchall()
        runs: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            item["details"] = _loads(item.pop("details_json", None), [])
            runs.append(item)
        return runs

    def last_reconciliation_run(self) -> dict[str, Any] | None:
        runs = self.list_reconciliation_runs(limit=1)
        return runs[0] if runs else None

    def close(self) -> None:
        with self._lock:
            try:
                self._db.close()
            except sqlite3.Error:
                pass
