import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  ApiError,
  consoleApi,
  type DataSourceMode,
  type LiveApiSnapshot,
} from "../services/api";
import type {
  ActionDecisionRequest,
  ActionDecisionResponse,
  RunCycleResponse,
} from "../types/console";

export interface FailedResumeEntry {
  actionId: string;
  error: string;
  occurredAt: string;
}

interface DataModeContextValue {
  mode: DataSourceMode;
  setMode: (next: DataSourceMode) => void;
  liveSnapshot: LiveApiSnapshot | null;
  loading: boolean;
  error: string | null;
  apiReachable: boolean;
  lastFetchedAt: string | null;
  mutatingActionIds: Record<string, boolean>;
  cycleRunning: boolean;
  failedResumes: FailedResumeEntry[];
  refreshLive: () => Promise<void>;
  runAgentCycle: (threadId: string) => Promise<RunCycleResponse>;
  submitApprovalDecision: (
    actionId: string,
    approve: boolean,
    body: ActionDecisionRequest
  ) => Promise<ActionDecisionResponse>;
  submitRetryResume: (actionId: string) => Promise<ActionDecisionResponse>;
}

const DataModeContext = createContext<DataModeContextValue | null>(null);

export function DataModeProvider({ children }: { children: ReactNode }) {
  // Normal mode is Live API; failures surface explicitly instead of silently falling back.
  const [mode, setMode] = useState<DataSourceMode>("live_api");
  const [liveSnapshot, setLiveSnapshot] = useState<LiveApiSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [apiReachable, setApiReachable] = useState<boolean>(false);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);
  const [mutatingActionIds, setMutatingActionIds] = useState<
    Record<string, boolean>
  >({});
  const [cycleRunning, setCycleRunning] = useState<boolean>(false);
  const [failedResumes, setFailedResumes] = useState<FailedResumeEntry[]>([]);

  /**
   * Load core dashboard data first.
   * Analytics loads separately so a slow Parquet query does not block the dashboard.
   * This function does not trigger an agent cycle.
   */
  const refreshLive = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const snapshot = await consoleApi.fetchReadOnlySnapshot();

      // Publish the core dashboard data immediately.
      setLiveSnapshot(snapshot);
      setApiReachable(true);
      setLastFetchedAt(new Date().toISOString());

      // Fetch expensive analytics in the background.
      void consoleApi
        .getFailureRateByModelFamily()
        .then((familyRes) => {
          setLiveSnapshot((current) =>
            current
              ? {
                  ...current,
                  horizonDays: familyRes.horizon_days ?? null,
                  modelFamilyFailureRates:
                    familyRes.failure_rate_by_model_family ?? [],
                }
              : current
          );
        })
        .catch(() => {
          // Analytics is optional; don't mark the core API offline.
        });
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.status > 0
            ? `API returned HTTP ${err.status}: ${err.detail}`
            : err.detail
          : "Unexpected error while querying local FastAPI backend.";

      setError(msg);
      setApiReachable(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (mode === "live_api") {
      void refreshLive();
    }
  }, [mode, refreshLive]);

  const runAgentCycle = useCallback(
    async (threadId: string): Promise<RunCycleResponse> => {
      if (cycleRunning) {
        throw new Error("A cycle request is already in flight.");
      }

      setCycleRunning(true);

      try {
        const res = await consoleApi.runCycle({
          thread_id: threadId.trim() || "default-fleet",
        });

        await refreshLive();
        return res;
      } finally {
        setCycleRunning(false);
      }
    },
    [cycleRunning, refreshLive]
  );

  const submitApprovalDecision = useCallback(
    async (
      actionId: string,
      approve: boolean,
      body: ActionDecisionRequest
    ): Promise<ActionDecisionResponse> => {
      if (mutatingActionIds[actionId]) {
        throw new Error(
          `A decision request for ${actionId} is already in flight.`
        );
      }

      setMutatingActionIds((prev) => ({ ...prev, [actionId]: true }));

      try {
        const response = approve
          ? await consoleApi.approveAction(actionId, body)
          : await consoleApi.rejectAction(actionId, body);

        setFailedResumes((prev) =>
          prev.filter((item) => item.actionId !== actionId)
        );

        await refreshLive();
        return response;
      } catch (err) {
        if (err instanceof ApiError && err.status === 502) {
          setFailedResumes((prev) => [
            {
              actionId,
              error: err.detail,
              occurredAt: new Date().toISOString(),
            },
            ...prev.filter((item) => item.actionId !== actionId),
          ]);
        }

        // Refresh after errors so the pending queue reflects server state.
        await refreshLive();
        throw err;
      } finally {
        setMutatingActionIds((prev) => {
          const next = { ...prev };
          delete next[actionId];
          return next;
        });
      }
    },
    [mutatingActionIds, refreshLive]
  );

  const submitRetryResume = useCallback(
    async (actionId: string): Promise<ActionDecisionResponse> => {
      if (mutatingActionIds[actionId]) {
        throw new Error(`A resume retry for ${actionId} is already in flight.`);
      }

      setMutatingActionIds((prev) => ({ ...prev, [actionId]: true }));

      try {
        const response = await consoleApi.retryResume(actionId);

        setFailedResumes((prev) =>
          prev.filter((item) => item.actionId !== actionId)
        );

        await refreshLive();
        return response;
      } catch (err) {
        await refreshLive();
        throw err;
      } finally {
        setMutatingActionIds((prev) => {
          const next = { ...prev };
          delete next[actionId];
          return next;
        });
      }
    },
    [mutatingActionIds, refreshLive]
  );

  const value = useMemo<DataModeContextValue>(
    () => ({
      mode,
      setMode,
      liveSnapshot,
      loading,
      error,
      apiReachable,
      lastFetchedAt,
      mutatingActionIds,
      cycleRunning,
      failedResumes,
      refreshLive,
      runAgentCycle,
      submitApprovalDecision,
      submitRetryResume,
    }),
    [
      mode,
      liveSnapshot,
      loading,
      error,
      apiReachable,
      lastFetchedAt,
      mutatingActionIds,
      cycleRunning,
      failedResumes,
      refreshLive,
      runAgentCycle,
      submitApprovalDecision,
      submitRetryResume,
    ]
  );

  return (
    <DataModeContext.Provider value={value}>
      {children}
    </DataModeContext.Provider>
  );
}

export function useDataMode(): DataModeContextValue {
  const ctx = useContext(DataModeContext);

  if (!ctx) {
    throw new Error("useDataMode must be used within a DataModeProvider.");
  }

  return ctx;
}