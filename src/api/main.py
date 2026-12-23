
"""FastAPI approval and audit service (README.md section 20,
docs/design_goal.md section 15). Human review requires a mandatory
operator id and reason code (docs/design_goal.md section 15 "Human Review
Requirements").

The compiled agent graph is opened once for the process lifetime (via the
lifespan handler below) rather than per-request, since LangGraph threads
must persist across the "propose -> pending review -> approve/reject ->
resume" request sequence. It defaults to the same demo wiring as
make agent-demo (src/agent/demo.py) until a real fleet simulator/model are
plugged in for a given deployment; override app.state.orchestrator (or the
get_orchestrator dependency, in tests) to use real ones.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock

from fastapi import Depends, FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from src.agent.orchestrator import AgentOrchestrator, ResumeFailed
from src.agent.service import service_orchestrator
from src.api.store import InMemoryAuditStore, get_store
from src.api.upload_history import (
    get_upload_history,
    get_upload_by_id,
    save_daily_upload,
    update_ingestion_status,
)
from src.config import ModelSettings, load_yaml
from src.ingest.backblaze import ingest_backblaze_file
from src.reliability.analytics import failure_rate_by_model_family
from src.reliability.audit_export import (
    export_decisions_to_csv,
    export_decisions_to_parquet,
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Deliberately no apply_memory_limit_from_config() call here: this
    # module (and its app object) is imported directly by the test suite
    # via FastAPI's TestClient. make api applies the limit in
    # pipelines/run_api.py instead.
    #
    # The same graph, checkpoint file, audit store and guardrail counters
    # as the sweep job (src/agent/service.py).
    with service_orchestrator() as orchestrator:
        app.state.orchestrator = orchestrator
        yield


app = FastAPI(
    title="Disk Failure Self-Healing Agent — Approval & Audit API",
    lifespan=lifespan,
)


def get_orchestrator() -> AgentOrchestrator:
    """FastAPI dependency; overridden in tests to avoid the real demo graph."""
    return app.state.orchestrator


class ActionDecisionRequest(BaseModel):
    operator_id: str = Field(min_length=1)
    reason_code: str = Field(min_length=1)
    comment: str | None = None


class RunCycleRequest(BaseModel):
    thread_id: str = Field(min_length=1, default="default-fleet")


UPLOAD_ROOT = (
    Path(__file__).resolve().parents[2]
    / "data"
    / "uploads"
    / "backblaze"
)
UPLOAD_DB = (
    Path(__file__).resolve().parents[2]
    / "data"
    / "audit"
    / "uploads.sqlite"
)
MAX_UPLOAD_BYTES = 100 * 1024 * 1024


# Cache persisted prediction results within this API process.
# The cache retains at most 10,000 sorted prediction dictionaries.
_PREDICTIONS_CACHE_LOCK = Lock()
_PREDICTIONS_CACHE_KEY = None
_PREDICTIONS_CACHE_ROWS = None
_PREDICTIONS_CACHE_TOTAL_COUNT = 0
_PREDICTIONS_CACHE_SOURCE = None
_PREDICTIONS_CACHE_RISK_COUNTS = None


@app.post("/api/v1/uploads/daily-csv")
async def upload_daily_csv(file: UploadFile = File(...)):
    """Validate and persist one daily Backblaze CSV; does not score or execute actions."""
    filename = Path(file.filename or "").name

    if not filename.lower().endswith(".csv"):
        raise HTTPException(
            status_code=400,
            detail="Please upload a .csv file.",
        )

    staging_dir = UPLOAD_ROOT / ".staging"
    staging_dir.mkdir(parents=True, exist_ok=True)

    staged_path = (
        staging_dir
        / f"upload-{__import__('uuid').uuid4().hex}.csv"
    )
    total_bytes = 0

    try:
        with staged_path.open("wb") as destination:
            while True:
                chunk = await file.read(1024 * 1024)

                if not chunk:
                    break

                total_bytes += len(chunk)

                if total_bytes > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail="CSV exceeds the 100 MB upload limit.",
                    )

                destination.write(chunk)

        if total_bytes == 0:
            raise HTTPException(
                status_code=400,
                detail="The uploaded file is empty.",
            )

        try:
            record = save_daily_upload(
                staged_path,
                filename,
                UPLOAD_ROOT,
                UPLOAD_DB,
            )
        except (ValueError, UnicodeDecodeError) as exc:
            raise HTTPException(
                status_code=400,
                detail=str(exc),
            ) from exc

        return {
            "message": (
                "This file was already uploaded."
                if record["duplicate"]
                else "Daily CSV validated and saved."
            ),
            "upload": record,
            "scoring_status": "not_run",
            "recommendations_status": "not_generated",
        }

    finally:
        staged_path.unlink(missing_ok=True)
        await file.close()


@app.get("/api/v1/uploads/history")
def upload_history(
    limit: int = Query(default=100, ge=1, le=500),
):
    """Return persisted daily CSV upload history."""
    return {
        "uploads": get_upload_history(UPLOAD_DB, limit=limit)
    }


@app.post("/api/v1/uploads/{upload_id}/ingest")
def ingest_uploaded_daily_csv(upload_id: int):
    """Explicitly ingest one saved daily CSV into Bronze; never score or act."""
    record = get_upload_by_id(UPLOAD_DB, upload_id)

    if record is None:
        raise HTTPException(
            status_code=404,
            detail="Upload ID not found.",
        )

    status = record["ingestion_status"]

    if status == "ingested":
        raise HTTPException(
            status_code=409,
            detail="This upload is already ingested.",
        )

    if status == "ingesting":
        raise HTTPException(
            status_code=409,
            detail="This upload is already being ingested.",
        )

    csv_path = (
        UPLOAD_ROOT / record["stored_filename"]
    ).resolve()

    if (
        not csv_path.is_relative_to(UPLOAD_ROOT.resolve())
        or not csv_path.is_file()
    ):
        raise HTTPException(
            status_code=404,
            detail="Stored upload file was not found.",
        )

    repo_root = Path(__file__).resolve().parents[2]
    bronze_root = repo_root / "data" / "bronze" / "backblaze"

    try:
        update_ingestion_status(
            UPLOAD_DB,
            upload_id,
            "ingesting",
        )
        written = ingest_backblaze_file(
            csv_path,
            bronze_root,
        )
        update_ingestion_status(
            UPLOAD_DB,
            upload_id,
            "ingested",
        )

    except Exception as exc:
        try:
            update_ingestion_status(
                UPLOAD_DB,
                upload_id,
                "failed",
                str(exc),
            )
        except Exception:
            pass

        raise HTTPException(
            status_code=500,
            detail=(
                "Ingestion failed. Check upload history "
                "for the recorded error."
            ),
        ) from exc

    return {
        "message": (
            "Daily CSV ingested into Bronze. "
            "Scoring and actions were not run."
        ),
        "upload_id": upload_id,
        "date": record["date"],
        "row_count": record["row_count"],
        "ingestion_status": "ingested",
        "bronze_partitions": [
            str(path.relative_to(repo_root))
            for path in written
        ],
        "scoring_status": "not_run",
        "recommendations_status": "not_generated",
        "actions_status": "not_run",
    }


@app.post("/api/v1/agent/run-cycle")
def run_cycle(
    body: RunCycleRequest = RunCycleRequest(),
    orchestrator: AgentOrchestrator = Depends(get_orchestrator),
    store: InMemoryAuditStore = Depends(get_store),
):
    """Run one MAPE-K cycle and record its outcome."""
    outcome = orchestrator.run_cycle(body.thread_id)
    state = outcome.get("state", {})
    prediction_drives = (
        state.get("prediction_summary", {}).get("drives", [])
    )

    if "fleet_snapshot_id" in state:
        store.set_fleet_state(
            {
                "fleet_snapshot_id": state["fleet_snapshot_id"],
                "drives": prediction_drives,
            }
        )

    if "prediction_summary" in state:
        store.set_latest_predictions(prediction_drives)

    return outcome


@app.get("/api/v1/fleet/state")
def get_fleet_state(
    store: InMemoryAuditStore = Depends(get_store),
):
    state = store.get_fleet_state()

    if state is None:
        raise HTTPException(
            status_code=404,
            detail="No fleet state has been reported yet.",
        )

    return state


@app.get("/api/v1/predictions/latest")
def get_latest_predictions(
    store: InMemoryAuditStore = Depends(get_store),
    limit: int = Query(default=1000, ge=1, le=10000),
    persisted: bool = Query(default=False),
):
    """Serve highest-risk persisted scores, falling back to the audit store."""
    import json

    global _PREDICTIONS_CACHE_KEY
    global _PREDICTIONS_CACHE_ROWS
    global _PREDICTIONS_CACHE_TOTAL_COUNT
    global _PREDICTIONS_CACHE_SOURCE
    global _PREDICTIONS_CACHE_RISK_COUNTS

    predictions_dir = (
        Path(__file__).resolve().parents[2]
        / "data"
        / "audit"
        / "predictions"
    )

    files = (
        sorted(
            predictions_dir.glob("*.json"),
            reverse=True,
        )
        if persisted and predictions_dir.is_dir()
        else []
    )

    if files:
        source_path = files[0]

        try:
            file_stat = source_path.stat()

            cache_key = (
                str(source_path.resolve()),
                file_stat.st_size,
                file_stat.st_mtime_ns,
            )

            with _PREDICTIONS_CACHE_LOCK:
                if (
                    _PREDICTIONS_CACHE_KEY == cache_key
                    and _PREDICTIONS_CACHE_ROWS is not None
                    and _PREDICTIONS_CACHE_RISK_COUNTS is not None
                ):
                    cached_rows = [
                        dict(row)
                        for row in _PREDICTIONS_CACHE_ROWS
                    ]
                    total_count = _PREDICTIONS_CACHE_TOTAL_COUNT
                    source_name = _PREDICTIONS_CACHE_SOURCE
                    risk_counts = dict(
                        _PREDICTIONS_CACHE_RISK_COUNTS
                    )

                else:
                    with source_path.open(
                        "r",
                        encoding="utf-8",
                    ) as handle:
                        payload = json.load(handle)

                    rows = payload.get("predictions", [])

                    if isinstance(rows, list):
                        result = []

                        risk_counts = {
                            "drain": 0,
                            "migrate": 0,
                            "cordon": 0,
                            "warn": 0,
                            "monitor": 0,
                        }

                        for row in rows:
                            if not isinstance(row, dict):
                                continue

                            item = dict(row)
                            confidence = item.get(
                                "feature_confidence"
                            )

                            if isinstance(confidence, dict):
                                item["feature_confidence_detail"] = (
                                    confidence
                                )
                                item["feature_confidence"] = (
                                    confidence.get(
                                        "telemetry_coverage_30d"
                                    )
                                )

                            result.append(item)

                            score = item.get("p_fail")

                            if isinstance(score, (int, float)):
                                if score >= 0.935:
                                    risk_counts["drain"] += 1
                                elif score >= 0.857:
                                    risk_counts["migrate"] += 1
                                elif score >= 0.734:
                                    risk_counts["cordon"] += 1
                                elif score >= 0.53:
                                    risk_counts["warn"] += 1
                                else:
                                    risk_counts["monitor"] += 1

                        result.sort(
                            key=lambda item: float(
                                item.get("p_fail") or 0.0
                            ),
                            reverse=True,
                        )

                        total_count = len(result)
                        source_name = source_path.name

                        # The API accepts a maximum limit of 10,000.
                        cached_rows = [
                            dict(row)
                            for row in result[:10000]
                        ]

                        _PREDICTIONS_CACHE_KEY = cache_key
                        _PREDICTIONS_CACHE_ROWS = cached_rows
                        _PREDICTIONS_CACHE_TOTAL_COUNT = total_count
                        _PREDICTIONS_CACHE_SOURCE = source_name
                        _PREDICTIONS_CACHE_RISK_COUNTS = dict(
                            risk_counts
                        )

                    else:
                        cached_rows = None

        except (OSError, json.JSONDecodeError) as exc:
            raise HTTPException(
                status_code=500,
                detail=f"Could not read latest predictions: {exc}",
            ) from exc

        if cached_rows is not None:
            return {
                "predictions": cached_rows[:limit],
                "total_count": total_count,
                "returned_count": min(total_count, limit),
                "source": source_name,
                "risk_counts": risk_counts,
            }

    return {
        "predictions": store.get_latest_predictions()
    }


@app.get("/api/v1/actions/pending")
def get_pending_actions(
    store: InMemoryAuditStore = Depends(get_store),
):
    return {
        "actions": [
            vars(action)
            for action in store.list_pending_actions()
        ]
    }


@app.post("/api/v1/actions/{action_id}/approve")
def approve_action(
    action_id: str,
    body: ActionDecisionRequest,
    orchestrator: AgentOrchestrator = Depends(get_orchestrator),
):
    return _decide(
        orchestrator,
        action_id,
        approve=True,
        body=body,
    )


@app.post("/api/v1/actions/{action_id}/reject")
def reject_action(
    action_id: str,
    body: ActionDecisionRequest,
    orchestrator: AgentOrchestrator = Depends(get_orchestrator),
):
    return _decide(
        orchestrator,
        action_id,
        approve=False,
        body=body,
    )


@app.post("/api/v1/actions/{action_id}/retry-resume")
def retry_resume(
    action_id: str,
    orchestrator: AgentOrchestrator = Depends(get_orchestrator),
):
    """Resume a decided action whose resume failed."""
    try:
        outcome = orchestrator.retry_resume(action_id)

    except KeyError as exc:
        raise HTTPException(
            status_code=404,
            detail=str(exc),
        ) from exc

    except ValueError as exc:
        raise HTTPException(
            status_code=409,
            detail=str(exc),
        ) from exc

    except ResumeFailed as exc:
        raise HTTPException(
            status_code=502,
            detail=str(exc),
        ) from exc

    action = orchestrator.store.get_action(action_id)

    return {
        "decision": vars(action),
        "resume_outcome": outcome,
    }


def _decide(
    orchestrator: AgentOrchestrator,
    action_id: str,
    *,
    approve: bool,
    body: ActionDecisionRequest,
):
    try:
        outcome = orchestrator.resume_after_decision(
            action_id,
            approve=approve,
            operator_id=body.operator_id,
            reason_code=body.reason_code,
            comment=body.comment,
        )

    except KeyError as exc:
        raise HTTPException(
            status_code=404,
            detail=str(exc),
        ) from exc

    except ValueError as exc:
        raise HTTPException(
            status_code=409,
            detail=str(exc),
        ) from exc

    except ResumeFailed as exc:
        raise HTTPException(
            status_code=502,
            detail=str(exc),
        ) from exc

    action = orchestrator.store.get_action(action_id)

    return {
        "decision": vars(action),
        "resume_outcome": outcome,
    }


@app.get("/api/v1/audit/decisions")
def get_decisions(
    store: InMemoryAuditStore = Depends(get_store),
):
    return {
        "decisions": store.list_decisions()
    }


@app.get("/api/v1/audit/decisions/export")
def export_decisions(
    format: str = "csv",  # noqa: A002 - matches the documented query parameter
    store: InMemoryAuditStore = Depends(get_store),
):
    """Export the full decision audit trail."""
    decisions = store.list_decisions()

    if format == "csv":
        body = export_decisions_to_csv(decisions)
        media_type = "text/csv"
        filename = "audit_decisions.csv"

    elif format == "parquet":
        body = export_decisions_to_parquet(decisions)
        media_type = "application/octet-stream"
        filename = "audit_decisions.parquet"

    else:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported export format: {format!r}",
        )

    return Response(
        content=body,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        },
    )


@app.get("/api/v1/analytics/failure-rate-by-model-family")
def get_failure_rate_by_model_family(
    horizon_days: int | None = None,
):
    """Read model-family failure-rate analytics from DuckDB."""
    data_config = load_yaml("data.yaml")
    gold_dir = Path(data_config["gold_dir"])

    resolved_horizon = (
        horizon_days
        if horizon_days is not None
        else ModelSettings.load().primary_horizon_days
    )

    rows = failure_rate_by_model_family(
        gold_dir / "features" / "part.parquet",
        gold_dir / "labels" / "part.parquet",
        horizon_days=resolved_horizon,
    )

    return {
        "horizon_days": resolved_horizon,
        "failure_rate_by_model_family": rows,
    }


@app.get("/api/v1/reliability/trust-trend")
def get_trust_trend(
    store: InMemoryAuditStore = Depends(get_store),
):
    return {
        "trust_trend": store.trust_trend()
    }


@app.get("/api/v1/guardrails/violations")
def get_guardrail_violations(
    store: InMemoryAuditStore = Depends(get_store),
):
    return {
        "violations": store.list_guardrail_violations()
    }
