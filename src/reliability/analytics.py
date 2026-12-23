
"""DuckDB-backed analytics over the gold Parquet layer.

Queries Parquet files directly from disk and caches the most recent
result while the source files remain unchanged.
"""

from __future__ import annotations

from pathlib import Path
from threading import Lock
from typing import Any

import duckdb


_FAILURE_RATE_BY_MODEL_FAMILY_SQL = """
    SELECT
        f.model_family AS model_family,
        COUNT(*) AS drive_day_count,
        SUM(l.label) AS failure_count,
        AVG(l.label) AS failure_rate
    FROM read_parquet(?) AS f
    JOIN read_parquet(?) AS l
      ON f.drive_id = l.drive_id AND f.date = l.date
    WHERE l.horizon_days = ? AND l.label IS NOT NULL
    GROUP BY f.model_family
    ORDER BY failure_rate DESC
"""


# Keep one cached analytics result per Python process.
_CACHE_LOCK = Lock()
_CACHE_KEY: tuple[Any, ...] | None = None
_CACHE_RESULT: list[dict[str, Any]] | None = None


def failure_rate_by_model_family(
    features_path: Path,
    labels_path: Path,
    *,
    horizon_days: int,
) -> list[dict[str, Any]]:
    """Calculate failure rates with DuckDB and cache the latest result.

    The cached result is reused while both source files and the requested
    horizon remain unchanged. A lock prevents duplicate queries from
    running concurrently within this process.
    Returns [] if either source file does not exist.
    """
    global _CACHE_KEY, _CACHE_RESULT

    if not features_path.is_file() or not labels_path.is_file():
        return []

    # Include file size and modification time to detect source changes.
    features_stat = features_path.stat()
    labels_stat = labels_path.stat()

    cache_key = (
        str(features_path.resolve()),
        features_stat.st_size,
        features_stat.st_mtime_ns,
        str(labels_path.resolve()),
        labels_stat.st_size,
        labels_stat.st_mtime_ns,
        horizon_days,
    )

    with _CACHE_LOCK:
        if _CACHE_KEY == cache_key and _CACHE_RESULT is not None:
            # Return copies so callers cannot mutate the cached data.
            return [dict(row) for row in _CACHE_RESULT]

        with duckdb.connect(":memory:") as conn:
            cursor = conn.execute(
                _FAILURE_RATE_BY_MODEL_FAMILY_SQL,
                [
                    str(features_path),
                    str(labels_path),
                    horizon_days,
                ],
            )
            columns = [column[0] for column in cursor.description]
            rows = cursor.fetchall()

        result = [
            dict(zip(columns, row, strict=True))
            for row in rows
        ]

        _CACHE_KEY = cache_key
        _CACHE_RESULT = [dict(row) for row in result]

        return result
