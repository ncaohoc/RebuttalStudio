import React from "react";
import { RefreshCw } from "lucide-react";
import type { AgentUsageSummary } from "@rebuttal/shared";
import { formatResetCountdown, usageColor } from "../usageFormat";

interface Props {
  summaries: AgentUsageSummary[];
  nowMs: number;
  onRefresh: () => void;
}

const WINDOW_LABELS: Record<string, string> = { weekly: "Weekly", five_hour: "5 hours" };

const UsageCard: React.FC<{ u: AgentUsageSummary; nowMs: number }> = ({ u, nowMs }) => {
  const hasActivity = u.windowTotalTokens > 0 || u.weeklyTokens > 0 || u.windowRequests > 0;
  return (
    <section className="usage-card">
      <div className="agent-card-top">
        <strong>{u.agentName}</strong>
        {u.planLabel && <span className="badge badge-private">{u.planLabel}</span>}
      </div>

      {(u.quota?.windows ?? []).map((w, idx) => (
        <div key={w.label || `${w.kind}-${idx}`}>
          <div className="usage-row">
            <span>{w.label || WINDOW_LABELS[w.kind] || "Window"}</span>
            {w.resetsAt && <span className="muted">{formatResetCountdown(w.resetsAt, nowMs)}</span>}
            {w.usedPercent !== undefined && (
              <strong style={{ color: usageColor(w.usedPercent) }}>{Math.max(0, 100 - w.usedPercent)}% left</strong>
            )}
          </div>
          {w.usedPercent !== undefined && (
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${Math.max(0, 100 - w.usedPercent)}%`, background: usageColor(w.usedPercent) }}
              />
            </div>
          )}
        </div>
      ))}

      {hasActivity ? (
        <dl className="usage-stats">
          <dt>Last {u.windowHours}h</dt>
          <dd>{u.windowTotalTokens.toLocaleString()} tok</dd>
          <dt>This week</dt>
          <dd>{u.weeklyTokens.toLocaleString()} tok</dd>
          <dt>Cache reads</dt>
          <dd>{u.windowCacheReadTokens.toLocaleString()} tok</dd>
          <dt>Requests</dt>
          <dd>{u.windowRequests}</dd>
          {u.windowCostUsd !== null && (
            <>
              <dt>Cost</dt>
              <dd>${u.windowCostUsd.toFixed(4)}</dd>
            </>
          )}
        </dl>
      ) : (
        !u.quota?.windows.length && <div className="muted">No activity this week</div>
      )}

      {u.rateLimitResetAt && (
        <div className="muted">
          API rate limit: {u.rateLimitRemainingTokens?.toLocaleString() ?? "?"} tok left.{" "}
          {formatResetCountdown(u.rateLimitResetAt, nowMs)}
        </div>
      )}
    </section>
  );
};

export const UsagePanel: React.FC<Props> = ({ summaries, nowMs, onRefresh }) => {
  const available = summaries.filter((u) => u.available);
  const unavailable = summaries.filter((u) => !u.available);
  return (
    <>
      <div className="panel-intro">
        <span>Studio runs plus local CLI logs</span>
        <button
          className="btn btn-sm btn-ghost"
          onClick={onRefresh}
          title="Fetch fresh live quota from provider CLIs and local logs (~/.claude, ~/.codex)"
        >
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
      {available.map((u) => (
        <UsageCard key={u.agentId} u={u} nowMs={nowMs} />
      ))}
      {unavailable.length > 0 && (
        <details className="disclosure">
          <summary>Not set up ({unavailable.length})</summary>
          <div className="muted">{unavailable.map((u) => u.agentName).join(", ")}</div>
        </details>
      )}
    </>
  );
};
