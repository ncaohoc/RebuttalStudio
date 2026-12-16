import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, RefreshCw } from "lucide-react";
import type { GitStatus, PullRequestInfo, PullRequestList } from "@hivemind/shared";
import { api } from "../api";

const PR_STATUS: Record<PullRequestInfo["status"], { label: string; badge: string }> = {
  merged: { label: "Merged", badge: "badge-api" },
  closed: { label: "Closed", badge: "badge-failed" },
  draft: { label: "Draft", badge: "badge-neutral" },
  changes_requested: { label: "Changes requested", badge: "badge-failed" },
  approved: { label: "Approved", badge: "badge-shared" },
  review_required: { label: "Waiting for review", badge: "badge-cli" },
  open: { label: "Open", badge: "badge-shared" },
};
const CHECKS = {
  passed: { label: "CI passed", badge: "badge-shared" },
  failed: { label: "CI failed", badge: "badge-failed" },
  pending: { label: "CI running", badge: "badge-cli" },
};

type Filter = "all" | "open" | "merged" | "closed";
const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "merged", label: "Merged" },
  { id: "closed", label: "Closed" },
];
const matches = (pr: PullRequestInfo, filter: Filter) =>
  filter === "all" || (filter === "open" ? !["merged", "closed"].includes(pr.status) : pr.status === filter);

function describeFiles(s: GitStatus): string {
  const parts = [
    s.conflicted && `${s.conflicted} conflicted`,
    s.changed && `${s.changed} changed`,
    s.untracked && `${s.untracked} untracked`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "No uncommitted changes";
}

function formatFetchTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return "Never fetched";
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "Fetched just now";
  if (minutes < 60) return `Fetched ${minutes} min ago`;
  return `Fetched ${new Date(iso).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}`;
}

interface Props {
  sessionId: string;
  agentsWorking: boolean;
  nowMs: number;
}

/** Branch state of the workspace and its GitHub pull requests. Remount with a new key to switch session. */
export const GitStatusPanel: React.FC<Props> = ({ sessionId, agentsWorking, nowMs }) => {
  const [status, setStatus] = useState<GitStatus | null | undefined>(undefined); // undefined: still loading
  const [prs, setPrs] = useState<PullRequestList | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [busy, setBusy] = useState<"fetch" | "pull" | "refresh" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const failed = (err: unknown): PullRequestList => ({ pullRequests: [], error: String(err) });
    await Promise.all([
      api
        .getGitStatus(sessionId)
        .catch(() => ({ status: null }))
        .then((r) => mounted.current && setStatus(r.status)),
      api
        .listPullRequests(sessionId)
        .catch(failed)
        .then((r) => mounted.current && setPrs(r)),
    ]);
  }, [sessionId]);

  // On open, and again once agents finish, since they may have pulled, committed or opened a pull request
  useEffect(() => {
    if (!agentsWorking) void refresh();
  }, [agentsWorking, refresh]);

  const run = async (action: "fetch" | "pull" | "refresh") => {
    setBusy(action);
    setMessage(null);
    try {
      if (action !== "refresh") {
        const { ok, output } = await api.syncGit(sessionId, action);
        const text = ok ? (action === "pull" ? output || "Pulled." : "Fetched.") : output;
        if (mounted.current) setMessage({ ok, text });
      }
      await refresh();
    } catch (err) {
      if (mounted.current) setMessage({ ok: false, text: String(err) });
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  if (status === undefined) return <div className="muted">Loading Git status…</div>;
  if (status === null) return <div className="muted">This folder is not a Git repository.</div>;

  const shown = prs?.pullRequests.filter((pr) => matches(pr, filter)) ?? [];
  return (
    <>
      <div className="agent-card">
        <div className="agent-card-top">
          <strong className="git-branch">{status.branch}</strong>
          {status.upstream && status.behind !== undefined ? (
            <span className="git-distance" title={`Compared with ${status.upstream} as of the last fetch`}>
              <span className={status.behind ? "git-behind" : ""}>
                <ArrowDown size={11} /> {status.behind} behind
              </span>
              <span>
                <ArrowUp size={11} /> {status.ahead} ahead
              </span>
            </span>
          ) : (
            <span className="badge badge-neutral">No upstream</span>
          )}
        </div>
        <div className="muted">
          {describeFiles(status)} · {formatFetchTime(status.lastFetchAt, nowMs)}
        </div>
        <div className="git-actions">
          <button className="btn btn-sm" disabled={busy !== null} onClick={() => void run("fetch")}>
            {busy === "fetch" ? "Fetching…" : "Fetch"}
          </button>
          <button
            className="btn btn-sm btn-primary"
            disabled={busy !== null || agentsWorking || !status.upstream}
            onClick={() => void run("pull")}
            title={
              agentsWorking
                ? "Wait until the agents finish"
                : status.upstream
                ? "Fast-forward only: never creates a merge"
                : "This branch has no upstream to pull from"
            }
          >
            {busy === "pull" ? "Pulling…" : "Pull"}
          </button>
          <button
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void run("refresh")}
            title="Refresh status and pull requests"
            aria-label="Refresh status and pull requests"
          >
            <RefreshCw size={11} />
          </button>
        </div>
        {message && (
          <pre className={`git-message ${message.ok ? "" : "failed"}`} role="status">
            {message.text}
          </pre>
        )}
      </div>

      <div className="git-pr-header">
        <span className="muted">Pull requests</span>
        <div className="driver-toggle">
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={filter === id ? "active-mcp" : ""}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {prs === null ? (
        <div className="muted">Loading pull requests…</div>
      ) : prs.error ? (
        <div className="muted">{prs.error}</div>
      ) : shown.length === 0 ? (
        <div className="muted">{filter === "all" ? "No pull requests yet." : `No ${filter} pull requests.`}</div>
      ) : (
        <div className="git-pr-list">
          {shown.map((pr) => (
            <a
              key={pr.number}
              className="agent-card git-pr"
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
            >
              <strong>
                #{pr.number} {pr.title}
              </strong>
              <span className="muted">
                {pr.branch}
                {pr.author && ` · ${pr.author}`}
              </span>
              <span className="git-actions">
                <span className={`badge ${PR_STATUS[pr.status].badge}`}>{PR_STATUS[pr.status].label}</span>
                {pr.checks && <span className={`badge ${CHECKS[pr.checks].badge}`}>{CHECKS[pr.checks].label}</span>}
              </span>
            </a>
          ))}
        </div>
      )}
    </>
  );
};
