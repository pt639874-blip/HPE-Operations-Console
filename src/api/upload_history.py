"""Validation and persistent history for daily Backblaze CSV uploads."""
from __future__ import annotations

from contextlib import closing

import csv
import hashlib
import shutil
import sqlite3
from datetime import date, datetime, timezone
from pathlib import Path

from src.ingest.backblaze import REQUIRED_COLUMNS


def validate_daily_csv(path: Path) -> dict:
    """Validate a daily CSV and return its date and row count."""
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        columns = reader.fieldnames or []
        missing = sorted(set(REQUIRED_COLUMNS) - set(columns))
        if missing:
            raise ValueError(f"Missing required columns: {missing}")

        upload_date = None
        row_count = 0
        for row in reader:
            raw_date = (row.get("date") or "").strip()
            if not raw_date:
                continue
            try:
                parsed_date = date.fromisoformat(raw_date[:10])
            except ValueError as exc:
                raise ValueError(f"Invalid date value: {raw_date!r}") from exc

            if upload_date is None:
                upload_date = parsed_date
            elif parsed_date != upload_date:
                raise ValueError(
                    "Upload must contain data for exactly one day. "
                    "Please upload a daily CSV, not a quarterly file."
                )

            if not (row.get("serial_number") or "").strip():
                raise ValueError("A row has an empty serial_number.")
            row_count += 1

        if upload_date is None or row_count == 0:
            raise ValueError("The CSV contains no valid dated drive rows.")

    return {"date": upload_date.isoformat(), "row_count": row_count}


def save_daily_upload(
    staged_path: Path,
    original_filename: str,
    upload_root: Path,
    database_path: Path,
) -> dict:
    """Validate, persist without overwriting, and record an upload."""
    details = validate_daily_csv(staged_path)

    digest = hashlib.sha256()
    with staged_path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    sha256 = digest.hexdigest()

    upload_root.mkdir(parents=True, exist_ok=True)
    database_path.parent.mkdir(parents=True, exist_ok=True)

    with closing(sqlite3.connect(database_path, timeout=30)) as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS daily_uploads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                upload_date TEXT NOT NULL,
                original_filename TEXT NOT NULL,
                stored_filename TEXT NOT NULL,
                sha256 TEXT NOT NULL UNIQUE,
                row_count INTEGER NOT NULL,
                file_size_bytes INTEGER NOT NULL,
                uploaded_at TEXT NOT NULL
            )
        """)

        existing = conn.execute(
            "SELECT id, upload_date, original_filename, stored_filename, "
            "sha256, row_count, file_size_bytes, uploaded_at "
            "FROM daily_uploads WHERE sha256 = ?",
            (sha256,),
        ).fetchone()

        if existing:
            return {
                "id": existing[0],
                "date": existing[1],
                "original_filename": existing[2],
                "stored_filename": existing[3],
                "sha256": existing[4],
                "row_count": existing[5],
                "file_size_bytes": existing[6],
                "uploaded_at": existing[7],
                "duplicate": True,
            }

        stored_filename = f"{details['date']}_{sha256[:16]}.csv"
        destination = upload_root / stored_filename

        if not destination.exists():
            shutil.copyfile(staged_path, destination)

        uploaded_at = datetime.now(timezone.utc).isoformat()
        cursor = conn.execute(
            "INSERT INTO daily_uploads "
            "(upload_date, original_filename, stored_filename, sha256, "
            "row_count, file_size_bytes, uploaded_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                details["date"],
                Path(original_filename).name,
                stored_filename,
                sha256,
                details["row_count"],
                destination.stat().st_size,
                uploaded_at,
            ),
        )
        conn.commit()
        upload_id = cursor.lastrowid

    return {
        "id": upload_id,
        "date": details["date"],
        "original_filename": Path(original_filename).name,
        "stored_filename": stored_filename,
        "sha256": sha256,
        "row_count": details["row_count"],
        "file_size_bytes": destination.stat().st_size,
        "uploaded_at": uploaded_at,
        "duplicate": False,
    }




def _ensure_ingestion_status_table(conn: sqlite3.Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS upload_ingestion_status (
            upload_id INTEGER PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'pending',
            error TEXT,
            ingested_at TEXT
        )
    """)


def get_upload_history(database_path: Path, limit: int = 100) -> list[dict]:
    """Return recent uploads with their independently stored ingestion status."""
    if not database_path.exists():
        return []

    with closing(sqlite3.connect(database_path, timeout=30)) as conn:
        conn.row_factory = sqlite3.Row
        _ensure_ingestion_status_table(conn)
        rows = conn.execute(
            "SELECT u.id, u.upload_date AS date, u.original_filename, "
            "u.stored_filename, u.sha256, u.row_count, u.file_size_bytes, "
            "u.uploaded_at, COALESCE(s.status, 'pending') AS ingestion_status, "
            "s.error AS ingestion_error, s.ingested_at "
            "FROM daily_uploads u LEFT JOIN upload_ingestion_status s "
            "ON s.upload_id = u.id ORDER BY u.id DESC LIMIT ?",
            (max(1, min(limit, 500)),),
        ).fetchall()
    return [dict(row) for row in rows]


def get_upload_by_id(database_path: Path, upload_id: int) -> dict | None:
    """Return one upload record by its database ID."""
    if not database_path.exists():
        return None

    with closing(sqlite3.connect(database_path, timeout=30)) as conn:
        conn.row_factory = sqlite3.Row
        _ensure_ingestion_status_table(conn)
        row = conn.execute(
            "SELECT u.id, u.upload_date AS date, u.original_filename, "
            "u.stored_filename, u.sha256, u.row_count, u.file_size_bytes, "
            "u.uploaded_at, COALESCE(s.status, 'pending') AS ingestion_status, "
            "s.error AS ingestion_error, s.ingested_at "
            "FROM daily_uploads u LEFT JOIN upload_ingestion_status s "
            "ON s.upload_id = u.id WHERE u.id = ?",
            (upload_id,),
        ).fetchone()
    return dict(row) if row else None


def update_ingestion_status(
    database_path: Path,
    upload_id: int,
    status: str,
    error: str | None = None,
) -> None:
    """Save ingestion progress without modifying the original upload record."""
    allowed = {"pending", "ingesting", "ingested", "failed"}
    if status not in allowed:
        raise ValueError(f"Unsupported ingestion status: {status}")

    database_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database_path, timeout=30)) as conn:
        _ensure_ingestion_status_table(conn)
        exists = conn.execute(
            "SELECT 1 FROM daily_uploads WHERE id = ?", (upload_id,)
        ).fetchone()
        if exists is None:
            raise ValueError(f"Upload ID {upload_id} was not found.")

        ingested_at = (
            datetime.now(timezone.utc).isoformat() if status == "ingested" else None
        )
        conn.execute(
            "INSERT INTO upload_ingestion_status "
            "(upload_id, status, error, ingested_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(upload_id) DO UPDATE SET "
            "status=excluded.status, error=excluded.error, "
            "ingested_at=CASE WHEN excluded.status = 'ingested' "
            "THEN excluded.ingested_at ELSE upload_ingestion_status.ingested_at END",
            (upload_id, status, error[:2000] if error else None, ingested_at),
        )
        conn.commit()
