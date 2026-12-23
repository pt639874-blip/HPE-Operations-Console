import { Download, RefreshCw, UploadCloud } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { TrustTrendChart } from "../components/Charts";
import { DataModeStatusBanner } from "../components/DataModeStatusBanner";
import { StateBanner } from "../components/StateBanner";
import { severityBadge, StatusBadge, tierBadge } from "../components/StatusBadge";
import { useDataMode } from "../context/DataModeContext";
import {
  DEMO_DECISIONS,
  DEMO_FAMILY_FAILURE_RATES,
  DEMO_GUARDRAIL_VIOLATIONS,
  DEMO_TRUST_TREND,
  GUARDRAIL_RULES,
} from "../fixtures/demoData";
import { consoleApi, type DailyUploadRecord } from "../services/api";

export function HistoryPage() {
  const { mode, liveSnapshot, apiReachable } = useDataMode();
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploads, setUploads] = useState<DailyUploadRecord[]>([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [ingestingId, setIngestingId] = useState<number | null>(null);
  const [uploadNotice, setUploadNotice] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);

  async function refreshUploadHistory() {
    setHistoryBusy(true);
    try {
      const result = await consoleApi.getUploadHistory();
      setUploads(result.uploads ?? []);
    } catch (error) {
      setUploadNotice({
        kind: "error",
        message: error instanceof Error ? error.message : "Could not load upload history.",
      });
    } finally {
      setHistoryBusy(false);
    }
  }

  useEffect(() => {
    if (mode === "live_api" && apiReachable) {
      void refreshUploadHistory();
    }
  }, [mode, apiReachable]);

  async function handleDailyUpload() {
    if (!selectedFile || uploadBusy) return;
    if (!selectedFile.name.toLowerCase().endsWith(".csv")) {
      setUploadNotice({ kind: "error", message: "Please select a CSV file." });
      return;
    }

    setUploadBusy(true);
    setUploadNotice(null);
    try {
      const result = await consoleApi.uploadDailyCsv(selectedFile);
      setUploadNotice({
        kind: "success",
        message: `${result.message} ${result.upload.row_count.toLocaleString()} drive rows for ${result.upload.date}. Scoring has not run.`,
      });
      setSelectedFile(null);
      const history = await consoleApi.getUploadHistory();
      setUploads(history.uploads ?? []);
    } catch (error) {
      setUploadNotice({
        kind: "error",
        message: error instanceof Error ? error.message : "CSV upload failed.",
      });
    } finally {
      setUploadBusy(false);
    }
  }

  async function handleIngestUpload(upload: DailyUploadRecord) {
    if (ingestingId !== null || upload.ingestion_status === "ingested") return;

    setIngestingId(upload.id);
    setUploadNotice(null);

    try {
      const result = await consoleApi.ingestDailyUpload(upload.id);
      setUploadNotice({
        kind: "success",
        message: `${result.message} Scoring, recommendations, and drive actions were not run.`,
      });
      await refreshUploadHistory();
    } catch (error) {
      setUploadNotice({
        kind: "error",
        message: error instanceof Error ? error.message : "CSV ingestion failed.",
      });
      await refreshUploadHistory();
    } finally {
      setIngestingId(null);
    }
  }

  const decisions =
    mode === "demo_fixture" ? DEMO_DECISIONS : (liveSnapshot?.decisions ?? []);
  const trustTrend =
    mode === "demo_fixture" ? DEMO_TRUST_TREND : (liveSnapshot?.trustTrend ?? []);
  const violations =
    mode === "demo_fixture" ? DEMO_GUARDRAIL_VIOLATIONS : (liveSnapshot?.guardrailViolations ?? []);
  const familyRates =
    mode === "demo_fixture"
      ? DEMO_FAMILY_FAILURE_RATES
      : (liveSnapshot?.modelFamilyFailureRates ?? []);

  return (
    <>
      <DataModeStatusBanner />

      {exportNotice ? (
        <StateBanner
          variant="demo"
          title="Export Preview (Demo Mode)"
          description={exportNotice}
          action={
            <button type="button" className="btn" onClick={() => setExportNotice(null)}>
              Dismiss
            </button>
          }
        />
      ) : null}


      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Daily CSV Upload</h2>
            <p className="panel-subtitle">
              Upload one Backblaze day at a time. Files are validated and stored;
              scoring and drive actions are not triggered by upload.
            </p>
          </div>
          <div className="toolbar-group">
            <button
              type="button"
              className="btn"
              onClick={() => void refreshUploadHistory()}
              disabled={mode !== "live_api" || !apiReachable || historyBusy}
            >
              <RefreshCw size={14} /> {historyBusy ? "Refreshing..." : "Refresh history"}
            </button>
          </div>
        </div>

        {mode !== "live_api" || !apiReachable ? (
          <StateBanner
            variant="empty"
            title="Connect to the live API to upload files"
            description="Switch to Live API mode and start the backend. Demo mode does not accept uploads."
          />
        ) : (
          <>
            <div className="toolbar-group" style={{ alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="file"
                accept=".csv,text/csv"
                aria-label="Select daily Backblaze CSV"
                className="btn"
                disabled={uploadBusy}
                onChange={(event) => {
                  setSelectedFile(event.target.files?.[0] ?? null);
                  setUploadNotice(null);
                }}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={!selectedFile || uploadBusy}
                onClick={() => void handleDailyUpload()}
              >
                <UploadCloud size={14} /> {uploadBusy ? "Uploading..." : "Upload daily CSV"}
              </button>
            </div>

            {selectedFile ? (
              <p className="panel-subtitle" style={{ marginTop: 10 }}>
                Selected: {selectedFile.name} ({(selectedFile.size / (1024 * 1024)).toFixed(2)} MB)
              </p>
            ) : null}

            {uploadNotice ? (
              <div
                role="status"
                style={{
                  marginTop: 12,
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  color: uploadNotice.kind === "error" ? "var(--critical, #b42318)" : "var(--text-primary)",
                }}
              >
                {uploadNotice.message}
              </div>
            ) : null}

            <div className="panel-header" style={{ marginTop: 20 }}>
              <div>
                <h3 className="panel-title">Upload History</h3>
                <p className="panel-subtitle">
                  {uploads.length} recorded upload{uploads.length === 1 ? "" : "s"} · newest first
                </p>
              </div>
            </div>

            {uploads.length === 0 ? (
              <StateBanner
                variant="empty"
                title={historyBusy ? "Loading upload history" : "No daily uploads yet"}
                description={
                  historyBusy
                    ? "Retrieving persisted upload records."
                    : "Select a valid daily Backblaze CSV above to create the first record."
                }
              />
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Data Date</th>
                      <th>Original Filename</th>
                      <th>Drive Rows</th>
                      <th>Uploaded At</th>
                      <th>SHA-256</th>
                      <th>Ingestion Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {uploads.map((upload) => (
                      <tr key={upload.id}>
                        <td className="mono">{upload.date}</td>
                        <td>{upload.original_filename}</td>
                        <td className="mono">{upload.row_count.toLocaleString()}</td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {new Date(upload.uploaded_at).toLocaleString()}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {upload.sha256.slice(0, 12)}…
                        </td>
                        <td>
                          <StatusBadge
                            tone={
                              upload.ingestion_status === "ingested"
                                ? "good"
                                : upload.ingestion_status === "failed"
                                  ? "critical"
                                  : upload.ingestion_status === "ingesting"
                                    ? "watch"
                                    : "muted"
                            }
                            label={upload.ingestion_status ?? "pending"}
                          />
                          {upload.ingestion_error ? (
                            <div
                              title={upload.ingestion_error}
                              style={{
                                fontSize: 11,
                                color: "var(--critical, #b42318)",
                                marginTop: 4,
                              }}
                            >
                              {upload.ingestion_error}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn"
                            disabled={
                              ingestingId !== null ||
                              upload.ingestion_status === "ingested"
                            }
                            onClick={() => void handleIngestUpload(upload)}
                          >
                            {ingestingId === upload.id
                              ? "Ingesting..."
                              : upload.ingestion_status === "ingested"
                                ? "Ingested"
                                : "Ingest into Bronze"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      <section className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Reliability Trust Trend</h2>
              <p className="panel-subtitle">
                {mode === "live_api"
                  ? "Live `/api/v1/reliability/trust-trend`."
                  : "Demo fixture trust trajectory."}
              </p>
            </div>
          </div>
          <TrustTrendChart points={trustTrend} />
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                Failure Rate by Model Family
                {mode === "live_api" && liveSnapshot?.horizonDays
                  ? ` (${liveSnapshot.horizonDays}d)`
                  : ""}
              </h2>
              <p className="panel-subtitle">
                {mode === "live_api"
                  ? "DuckDB query over gold features/labels (`/api/v1/analytics/failure-rate-by-model-family`)."
                  : "Demo fixture model-family table."}
              </p>
            </div>
          </div>

          {familyRates.length === 0 ? (
            <StateBanner
              variant="empty"
              title="No model-family analytics available"
              description="DuckDB returns [] until `data/gold/features/part.parquet` and `data/gold/labels/part.parquet` are built (`make build-features` and `make build-labels`)."
            />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Model Family</th>
                    <th>Drive-Days</th>
                    <th>Failures</th>
                    <th>Failure Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {familyRates.map((row) => (
                    <tr key={row.model_family}>
                      <td>{row.model_family}</td>
                      <td className="mono">{row.drive_day_count.toLocaleString()}</td>
                      <td className="mono">{row.failure_count.toLocaleString()}</td>
                      <td className="mono">{(row.failure_rate * 100).toFixed(3)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Decision Audit Trail</h2>
            <p className="panel-subtitle">
              {mode === "live_api"
                ? "From `/api/v1/audit/decisions` with SQLite trust resolutions."
                : "Demo fixture decision records."}
            </p>
          </div>
          <div className="toolbar-group">
            {mode === "live_api" && apiReachable ? (
              <>
                <a
                  href={consoleApi.getAuditExportUrl("csv")}
                  download="audit_decisions.csv"
                  className="btn"
                >
                  <Download size={14} /> Export CSV
                </a>
                <a
                  href={consoleApi.getAuditExportUrl("parquet")}
                  download="audit_decisions.parquet"
                  className="btn"
                >
                  <Download size={14} /> Export Parquet
                </a>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={mode === "live_api"}
                  onClick={() =>
                    setExportNotice(
                      "Switch to Live API mode with the backend running to download /api/v1/audit/decisions/export?format=csv."
                    )
                  }
                >
                  <Download size={14} /> Export CSV
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={mode === "live_api"}
                  onClick={() =>
                    setExportNotice(
                      "Switch to Live API mode with the backend running to download /api/v1/audit/decisions/export?format=parquet."
                    )
                  }
                >
                  <Download size={14} /> Export Parquet
                </button>
              </>
            )}
          </div>
        </div>

        {decisions.length === 0 ? (
          <StateBanner
            variant="empty"
            title="No audit decisions recorded yet"
            description="Decisions appear after at least one MAPE-K cycle completes (`POST /api/v1/agent/run-cycle`)."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Drive</th>
                  <th>Action</th>
                  <th>Human Review</th>
                  <th>Trust (Prov / Final)</th>
                  <th>Post-Action Validation</th>
                  <th>Explanation</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((dec, idx) => (
                  <tr key={`${dec.decision_id ?? dec.action_id}-${idx}`}>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {dec.timestamp ?? "—"}
                    </td>
                    <td className="mono">
                      {dec.drive_id ? (
                        <Link to={`/drives/${encodeURIComponent(dec.drive_id)}`} className="btn-link">
                          {dec.drive_id}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {dec.proposed_action
                        ? tierBadge(dec.execution_result?.proposed_action ?? dec.proposed_action)
                        : "—"}
                    </td>
                    <td style={{ fontSize: 12 }}>
                      <div className="mono">{dec.human_decision ?? "not_required"}</div>
                      {dec.override_reason_code ? (
                        <div style={{ color: "var(--text-secondary)" }}>
                          {dec.override_reason_code}
                        </div>
                      ) : null}
                    </td>
                    <td className="mono">
                      {dec.trust_score_provisional !== null &&
                      dec.trust_score_provisional !== undefined
                        ? dec.trust_score_provisional.toFixed(2)
                        : "—"}{" "}
                      /{" "}
                      {dec.trust_score_final !== null && dec.trust_score_final !== undefined
                        ? dec.trust_score_final.toFixed(2)
                        : "pending"}
                    </td>
                    <td>
                      {dec.validation_result ? (
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          <StatusBadge
                            tone={dec.validation_result.data_integrity_ok ? "good" : "critical"}
                            label="Integrity"
                          />
                          <StatusBadge
                            tone={dec.validation_result.quorum_ok ? "good" : "critical"}
                            label="Quorum"
                          />
                        </div>
                      ) : (
                        <StatusBadge tone="muted" label="Not executed" />
                      )}
                    </td>
                    <td style={{ fontSize: 12, color: "var(--text-secondary)", maxWidth: 340 }}>
                      {dec.feature_explanations?.length
                        ? dec.feature_explanations.join(" ")
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Recorded Guardrail Violations</h2>
              <p className="panel-subtitle">From `/api/v1/guardrails/violations`.</p>
            </div>
          </div>

          {violations.length === 0 ? (
            <StateBanner
              variant="empty"
              title="No guardrail violations recorded"
              description="Pre-action and post-action rule violations will appear here when triggered."
            />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Rule</th>
                    <th>Severity</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {violations.map((v, idx) => (
                    <tr key={`${v.action_id ?? "act"}-${v.rule_id}-${idx}`}>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {v.action_id ?? "—"}
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {v.rule_id}
                      </td>
                      <td>{severityBadge(v.severity)}</td>
                      <td style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                        {v.message ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Configured Guardrail Policy (`configs/guardrails.yaml`)</h2>
              <p className="panel-subtitle">Static rule specification reference.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Rule ID</th>
                  <th>Severity</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {GUARDRAIL_RULES.map((rule) => (
                  <tr key={rule.id}>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {rule.id}
                    </td>
                    <td>{severityBadge(rule.severity)}</td>
                    <td style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                      {rule.description}
                      {rule.limit_label ? (
                        <span className="mono" style={{ marginLeft: 6, color: "var(--text-primary)" }}>
                          [{rule.limit_label}]
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </>
  );
}
