import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GitStatus, PullRequestInfo, PullRequestList } from "@rebuttal/shared";
import { runGit } from "./worktreeManager.js";

const execFileAsync = promisify(execFile);
const NETWORK_TIMEOUT_MS = 120_000;
const PR_FIELDS = "number,title,url,state,isDraft,reviewDecision,headRefName,author,statusCheckRollup";

/** Branch, distance to its upstream as of the last fetch, and uncommitted files; null outside a repository. */
export async function getGitStatus(cwd: string): Promise<GitStatus | null> {
  let raw: string;
  try {
    raw = await runGit(cwd, ["status", "--porcelain=v2", "--branch"], { GIT_OPTIONAL_LOCKS: "0" });
  } catch {
    return null;
  }
  const status: GitStatus = { branch: "(detached)", changed: 0, untracked: 0, conflicted: 0 };
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("# branch.head ")) status.branch = line.slice(14);
    else if (line.startsWith("# branch.upstream ")) status.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const [ahead, behind] = line.slice(12).split(" ");
      status.ahead = Math.abs(Number(ahead));
      status.behind = Math.abs(Number(behind));
    } else if (/^[12] /.test(line)) status.changed++;
    else if (line.startsWith("u ")) status.conflicted++;
    else if (line.startsWith("? ")) status.untracked++;
  }
  const fetchHead = (await runGit(cwd, ["rev-parse", "--git-path", "FETCH_HEAD"]).catch(() => "")).trim();
  const stat = fetchHead && fs.statSync(path.resolve(cwd, fetchHead), { throwIfNoEntry: false });
  if (stat) status.lastFetchAt = stat.mtime.toISOString();
  return status;
}

/** Fetches, or pulls only when no merge is needed, so the user's work is never left half merged. */
export async function syncWithRemote(
  cwd: string,
  action: "fetch" | "pull"
): Promise<{ ok: boolean; output: string }> {
  const args = action === "pull" ? ["pull", "--ff-only"] : ["fetch"];
  try {
    const output = await runGit(cwd, args, { GIT_TERMINAL_PROMPT: "0" }, NETWORK_TIMEOUT_MS);
    return { ok: true, output: output.trim() };
  } catch (err) {
    const e = err as { stderr?: string; killed?: boolean; message?: string };
    if (e.killed) return { ok: false, output: `git ${action} took too long and was stopped.` };
    return { ok: false, output: e.stderr?.trim() || e.message || `git ${action} failed.` };
  }
}

interface RawCheck {
  status?: string; // Check runs
  conclusion?: string;
  state?: string; // Commit statuses
}

interface RawPullRequest {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  reviewDecision?: string;
  headRefName: string;
  author?: { login?: string };
  statusCheckRollup?: RawCheck[] | null;
}

function summarizeChecks(checks: RawCheck[]): PullRequestInfo["checks"] {
  if (checks.length === 0) return undefined;
  const results = checks.map((c) => c.state ?? (c.status === "COMPLETED" ? c.conclusion : "PENDING") ?? "PENDING");
  if (results.some((r) => !["SUCCESS", "NEUTRAL", "SKIPPED", "PENDING", "EXPECTED"].includes(r))) return "failed";
  return results.some((r) => r === "PENDING" || r === "EXPECTED") ? "pending" : "passed";
}

function pullRequestStatus(pr: RawPullRequest): PullRequestInfo["status"] {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.isDraft) return "draft";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "changes_requested";
  if (pr.reviewDecision === "APPROVED") return "approved";
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "review_required";
  return "open";
}

/** Turns the JSON of `gh pr list` into what the Git tab shows. */
export function parsePullRequests(json: string): PullRequestInfo[] {
  return (JSON.parse(json) as RawPullRequest[]).map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.url,
    branch: pr.headRefName,
    author: pr.author?.login ?? "",
    status: pullRequestStatus(pr),
    checks: summarizeChecks(pr.statusCheckRollup ?? []),
  }));
}

/** The 30 newest pull requests of the repository in any state, through the user's own GitHub CLI login. */
export async function listPullRequests(cwd: string): Promise<PullRequestList> {
  try {
    const args = ["pr", "list", "--state", "all", "--limit", "30", "--json", PR_FIELDS];
    const { stdout } = await execFileAsync("gh", args, {
      cwd,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    return { pullRequests: parsePullRequests(stdout) };
  } catch (err) {
    const e = err as { code?: string | number; killed?: boolean; stderr?: string; message?: string };
    const stderr = e.stderr?.trim() ?? "";
    let error = stderr || e.message || "Could not load pull requests.";
    if (e.code === "ENOENT") error = "Install GitHub CLI (cli.github.com), then run: gh auth login";
    else if (e.killed) error = "GitHub did not answer in time.";
    // Checked before sign-in, because this message mentions "gh auth login" too
    else if (/no git remotes|known GitHub host/i.test(stderr)) error = "This repository has no GitHub remote.";
    else if (/gh auth login/i.test(stderr)) error = "Sign in to GitHub first. Run in the terminal: gh auth login";
    return { pullRequests: [], error };
  }
}
