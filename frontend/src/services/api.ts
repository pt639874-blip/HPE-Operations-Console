
/**
 * FastAPI service client for `src/api/main.py` via Vite's `/api` proxy -> `http://127.0.0.1:8000`.
 *
 * Read-only connectivity and snapshot fetching NEVER call `POST /api/v1/agent/run-cycle`.
 * Mutations (`runCycle`, `approveAction`, `rejectAction`, `retryResume`) are only invoked
 * on deliberate user interactions.
 */

import type {
  ActionDecisionRequest,
  ActionDecisionResponse,
  DecisionAuditRecord,
  FleetStateResponse,
  GuardrailViolation,
  LiveFleetDrive,
  ModelFamilyFailureRate,
  PendingAction,
  RunCycleRequest,
  RunCycleResponse,
  TrustTrendPoint,
} from "../types/console";

export type DataSourceMode = "live_api" | "demo_fixture";

export interface PredictionRiskCounts {
  drain: number;
  migrate: number;
  cordon: number;
  warn: number;
  monitor: number;
}

export interface DailyUploadRecord {
  id: number;
  date: string;
  original_filename: string;
  stored_filename: string;
  sha256: string;
  row_count: number;
  file_size_bytes: number;
  uploaded_at: string;
  duplicate?: boolean;
  ingestion_status?: "pending" | "ingesting" | "ingested" | "failed";
  ingestion_error?: string | null;
  ingested_at?: string | null;
}

export interface DailyUploadResponse {
  message: string;
  upload: DailyUploadRecord;
  scoring_status: string;
  recommendations_status: string;
}

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "";

type FailureRateByModelFamilyResponse = {
  horizon_days: number;
  failure_rate_by_model_family: ModelFamilyFailureRate[];
};

// Deduplicate concurrent requests for the same analytics query.
// The result is not cached here; subsequent refreshes can fetch fresh data.
let inFlightFailureRateRequest: {
  key: string;
  promise: Promise<FailureRateByModelFamilyResponse>;
} | null = null;

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

async function requestJson<T>(
  path: string,
  init?: RequestInit
): Promise<T> {
  let response: Response;

  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
      ...init,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Network request failed";

    throw new ApiError(
      0,
      `Cannot reach local FastAPI backend (${message}).`
    );
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status} ${response.statusText}`.trim();

    try {
      const payload = (await response.json()) as {
        detail?: unknown;
      };

      if (typeof payload.detail === "string") {
        detail = payload.detail;
      } else if (Array.isArray(payload.detail)) {
        detail = payload.detail
          .map((item) =>
            typeof item === "object" &&
            item !== null &&
            "msg" in item
              ? String((item as { msg: unknown }).msg)
              : JSON.stringify(item)
          )
          .join("; ");
      }
    } catch {
      // Keep status text fallback.
    }

    throw new ApiError(response.status, detail);
  }

  return (await response.json()) as T;
}

export interface LiveApiSnapshot {
  fleetState: FleetStateResponse | null;
  fleetNotReportedReason: string | null;
  predictions: LiveFleetDrive[];
  riskCounts: PredictionRiskCounts | null;
  predictionTotalCount: number | null;
  pendingActions: PendingAction[];
  decisions: DecisionAuditRecord[];
  trustTrend: TrustTrendPoint[];
  guardrailViolations: GuardrailViolation[];
  horizonDays: number | null;
  modelFamilyFailureRates: ModelFamilyFailureRate[];
}

export const consoleApi = {
  uploadDailyCsv(file: File): Promise<DailyUploadResponse> {
    const form = new FormData();
    form.append("file", file);

    return requestJson<DailyUploadResponse>(
      "/api/v1/uploads/daily-csv",
      {
        method: "POST",
        body: form,
        headers: {},
      }
    );
  },

  getUploadHistory(
    limit = 100
  ): Promise<{ uploads: DailyUploadRecord[] }> {
    const boundedLimit = Math.max(
      1,
      Math.min(500, Math.floor(limit))
    );

    return requestJson(
      `/api/v1/uploads/history?limit=${boundedLimit}`
    );
  },

  ingestDailyUpload(uploadId: number): Promise<{
    message: string;
    upload_id: number;
    date: string;
    row_count: number;
    ingestion_status: "ingested";
    bronze_partitions: string[];
    scoring_status: string;
    recommendations_status: string;
    actions_status: string;
  }> {
    return requestJson(
      `/api/v1/uploads/${uploadId}/ingest`,
      {
        method: "POST",
      }
    );
  },

  runCycle(
    body: RunCycleRequest = { thread_id: "default-fleet" }
  ): Promise<RunCycleResponse> {
    return requestJson<RunCycleResponse>(
      "/api/v1/agent/run-cycle",
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  },

  getFleetState(): Promise<FleetStateResponse> {
    return requestJson<FleetStateResponse>(
      "/api/v1/fleet/state"
    );
  },

  /**
   * A 404 means no fleet state has been reported yet.
   * This does not necessarily mean the backend is offline.
   */
  async getFleetStateOrEmpty(): Promise<{
    fleetState: FleetStateResponse | null;
    notReportedReason: string | null;
  }> {
    try {
      const fleetState = await consoleApi.getFleetState();

      return {
        fleetState,
        notReportedReason: null,
      };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        return {
          fleetState: null,
          notReportedReason: err.detail,
        };
      }

      throw err;
    }
  },

  /**
   * Fetch persisted predictions and normalize nested maturity data
   * for the frontend without modifying the source prediction records.
   */
  async getLatestPredictions(): Promise<{
    predictions: LiveFleetDrive[];
    total_count?: number;
    returned_count?: number;
    risk_counts?: PredictionRiskCounts;
  }> {
    const response = await requestJson<{
      predictions?: Array<
        LiveFleetDrive & {
          feature_confidence_detail?: {
            feature_maturity?: string | null;
          } | null;
        }
      >;
      total_count?: number;
      returned_count?: number;
      risk_counts?: PredictionRiskCounts;
    }>("/api/v1/predictions/latest?persisted=true");

    const predictions: LiveFleetDrive[] = (
      response.predictions ?? []
    ).map((drive) => ({
      ...drive,
      feature_maturity:
        drive.feature_maturity ??
        drive.feature_confidence_detail?.feature_maturity ??
        "UNKNOWN",
    }));

    return {
      ...response,
      predictions,
    };
  },

  getPendingActions(): Promise<{ actions: PendingAction[] }> {
    return requestJson("/api/v1/actions/pending");
  },

  approveAction(
    actionId: string,
    body: ActionDecisionRequest
  ): Promise<ActionDecisionResponse> {
    return requestJson<ActionDecisionResponse>(
      `/api/v1/actions/${encodeURIComponent(actionId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  },

  rejectAction(
    actionId: string,
    body: ActionDecisionRequest
  ): Promise<ActionDecisionResponse> {
    return requestJson<ActionDecisionResponse>(
      `/api/v1/actions/${encodeURIComponent(actionId)}/reject`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  },

  retryResume(actionId: string): Promise<ActionDecisionResponse> {
    return requestJson<ActionDecisionResponse>(
      `/api/v1/actions/${encodeURIComponent(actionId)}/retry-resume`,
      {
        method: "POST",
      }
    );
  },

  getAuditDecisions(): Promise<{
    decisions: DecisionAuditRecord[];
  }> {
    return requestJson("/api/v1/audit/decisions");
  },

  getAuditExportUrl(
    format: "csv" | "parquet" = "csv"
  ): string {
    return `${API_BASE}/api/v1/audit/decisions/export?format=${format}`;
  },

  /**
   * Fetch model-family analytics separately from core dashboard data.
   * Concurrent calls for the same query share one network request.
   */
  getFailureRateByModelFamily(
    horizonDays?: number
  ): Promise<FailureRateByModelFamilyResponse> {
    const query =
      horizonDays !== undefined
        ? `?horizon_days=${horizonDays}`
        : "";

    const key =
      `/api/v1/analytics/failure-rate-by-model-family${query}`;

    if (inFlightFailureRateRequest?.key === key) {
      return inFlightFailureRateRequest.promise;
    }

    const promise =
      requestJson<FailureRateByModelFamilyResponse>(key);

    const entry = { key, promise };
    inFlightFailureRateRequest = entry;

    // Clear after success or failure so later refreshes can fetch again.
    void promise.then(
      () => {
        if (inFlightFailureRateRequest === entry) {
          inFlightFailureRateRequest = null;
        }
      },
      () => {
        if (inFlightFailureRateRequest === entry) {
          inFlightFailureRateRequest = null;
        }
      }
    );

    return promise;
  },

  getTrustTrend(): Promise<{
    trust_trend: TrustTrendPoint[];
  }> {
    return requestJson(
      "/api/v1/reliability/trust-trend"
    );
  },

  getGuardrailViolations(): Promise<{
    violations: GuardrailViolation[];
  }> {
    return requestJson(
      "/api/v1/guardrails/violations"
    );
  },

  /**
   * Fast, strictly read-only snapshot of core GET endpoints.
   * Slow analytics loads separately and cannot block initial dashboard data.
   * Never calls POST /api/v1/agent/run-cycle.
   */
  async fetchReadOnlySnapshot(): Promise<LiveApiSnapshot> {
    const [
      fleetRes,
      predictionsRes,
      pendingRes,
      decisionsRes,
      trustRes,
      violationsRes,
    ] = await Promise.all([
      consoleApi.getFleetStateOrEmpty(),
      consoleApi.getLatestPredictions(),
      consoleApi.getPendingActions(),
      consoleApi.getAuditDecisions(),
      consoleApi.getTrustTrend(),
      consoleApi.getGuardrailViolations(),
    ]);

    return {
      fleetState: fleetRes.fleetState,
      fleetNotReportedReason: fleetRes.notReportedReason,
      predictions: predictionsRes.predictions ?? [],
      riskCounts: predictionsRes.risk_counts ?? null,
      predictionTotalCount: predictionsRes.total_count ?? null,
      pendingActions: pendingRes.actions ?? [],
      decisions: decisionsRes.decisions ?? [],
      trustTrend: trustRes.trust_trend ?? [],
      guardrailViolations: violationsRes.violations ?? [],
      horizonDays: null,
      modelFamilyFailureRates: [],
    };
  },
};
