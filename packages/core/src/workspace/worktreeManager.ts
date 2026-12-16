import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorktreeInfo } from "@hivemind/shared";
import { LEGACY_WORKSPACE_DIR, WORKSPACE_DIR, ensureWorkspaceDir } from "./appDirs.js";

const execFileAsync = promisify(execFile);
const SNAPSHOT_MESSAGE = "hivemind: uncommitted changes when the agent started";

export async function runGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeout = 20_000
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return stdout;
}

export async function isGitRepo(workspacePath: string): Promise<boolean> {
  try {
    await runGit(workspacePath, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

export async function listWorktrees(workspacePath: string): Promise<WorktreeInfo[]> {
  if (!(await isGitRepo(workspacePath))) return [];
  const raw = await runGit(workspacePath, ["worktree", "list", "--porcelain"]);
  const blocks = raw.trim().split(/\r?\n\r?\n/).filter(Boolean);
  const resolvedMain = path.resolve(workspacePath).toLowerCase();

  const results: WorktreeInfo[] = [];
  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch = "(detached)";
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = line.slice(9).trim();
      else if (line.startsWith("HEAD ")) head = line.slice(5).trim().slice(0, 8);
      else if (line.startsWith("branch ")) branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
    }
    if (!wtPath) continue;
    let changedFiles = 0;
    try {
      const status = await runGit(wtPath, ["status", "--porcelain"]);
      changedFiles = status.split(/\r?\n/).filter((l) => l.trim()).length;
    } catch {
      changedFiles = 0;
    }
    results.push({
      name: path.basename(wtPath),
      path: wtPath,
      branch,
      head,
      isMain: path.resolve(wtPath).toLowerCase() === resolvedMain,
      changedFiles,
    });
  }
  return results;
}

/** Worktrees need a repository with at least one commit, and agents must start in its root folder. */
export async function canUseWorktrees(workspacePath: string): Promise<boolean> {
  try {
    await runGit(workspacePath, ["rev-parse", "-q", "--verify", "HEAD"]);
    return (await runGit(workspacePath, ["rev-parse", "--show-prefix"])).trim() === "";
  } catch {
    return false;
  }
}

/**
 * Commit-ish holding the workspace as it is now, so an agent in a worktree does not work on stale
 * files. Uses a temporary index: the user's own index, files and branch are not touched.
 */
async function snapshotUncommitted(workspacePath: string): Promise<string> {
  const index = path.join(os.tmpdir(), `hivemind-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    const realIndex = (await runGit(workspacePath, ["rev-parse", "--git-path", "index"])).trim();
    fs.copyFileSync(path.resolve(workspacePath, realIndex), index);
    const ownDirs = [WORKSPACE_DIR, LEGACY_WORKSPACE_DIR].map((d) => `:(exclude)${d}`);
    await runGit(workspacePath, ["add", "-A", "--", ":/", ...ownDirs], env);
    const tree = (await runGit(workspacePath, ["write-tree"], env)).trim();
    const headTree = (await runGit(workspacePath, ["rev-parse", "HEAD^{tree}"])).trim();
    if (tree === headTree) return "HEAD";
    const identity = ["-c", "user.name=RebuttalStudio", "-c", "user.email=hivemind@localhost"];
    const commit = [...identity, "commit-tree", tree, "-p", "HEAD", "-m", SNAPSHOT_MESSAGE];
    return (await runGit(workspacePath, commit)).trim();
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export async function createWorktree(workspacePath: string, name: string): Promise<WorktreeInfo> {
  if (!(await isGitRepo(workspacePath))) {
    throw new Error(`Workspace is not a Git repository: ${workspacePath}`);
  }
  const safeName = name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 32) || "agent";
  const suffix = Date.now().toString(36).slice(-4);
  const branch = `hivemind/${safeName}-${suffix}`;
  const wtRoot = path.join(ensureWorkspaceDir(workspacePath), "worktrees");
  fs.mkdirSync(wtRoot, { recursive: true });
  const wtPath = path.join(wtRoot, `${safeName}-${suffix}`);

  const start = await snapshotUncommitted(workspacePath);
  await runGit(workspacePath, ["worktree", "add", "-b", branch, wtPath, start]);
  const all = await listWorktrees(workspacePath);
  const created = all.find((w) => path.resolve(w.path) === path.resolve(wtPath));
  return (
    created ?? {
      name: path.basename(wtPath),
      path: wtPath,
      branch,
      head: "HEAD",
      isMain: false,
      changedFiles: 0,
    }
  );
}

export async function getWorktreeDiff(worktreePath: string): Promise<string> {
  const status = await runGit(worktreePath, ["status", "--short"]);
  const diff = await runGit(worktreePath, ["diff", "HEAD"]);
  return [
    status.trim() ? `=== Changed Files ===\n${status.trim()}` : "=== No uncommitted changes ===",
    diff.trim() ? `\n=== Diff ===\n${diff.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 40_000);
}

export async function mergeWorktree(
  workspacePath: string,
  worktreePath: string,
  branch: string
): Promise<{ output: string }> {
  // Auto-commit uncommitted edits in the worktree so git merge can bring them cleanly to main
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  if (status.trim()) {
    await runGit(worktreePath, ["add", "-A"]);
    await runGit(worktreePath, ["commit", "-m", `hivemind: worktree changes from ${branch}`]);
  }
  // Replay only the agent's edits, without the copy of the user's uncommitted work they started from
  const commits = await runGit(workspacePath, ["log", "--reverse", "--format=%H %s", `HEAD..${branch}`]);
  const [snapshot, ...subject] = (commits.split(/\r?\n/)[0] ?? "").split(" ");
  if (subject.join(" ") === SNAPSHOT_MESSAGE) {
    const head = (await runGit(workspacePath, ["rev-parse", "HEAD"])).trim();
    try {
      await runGit(worktreePath, ["rebase", "--onto", head, snapshot]);
    } catch {
      await runGit(worktreePath, ["rebase", "--abort"]).catch(() => {});
      const dirty = (await runGit(workspacePath, ["status", "--porcelain"])).trim();
      throw new Error(
        dirty
          ? "The agent edited files that also have your uncommitted changes. Commit your changes in the workspace, then merge again."
          : `${branch} conflicts with newer commits in the workspace. Merge it by hand from ${worktreePath}.`
      );
    }
  }
  const mergeOut = await runGit(workspacePath, ["merge", "--no-ff", branch, "-m", `Merge ${branch} via RebuttalStudio`]);
  return { output: mergeOut.trim() || `Merged ${branch} cleanly.` };
}

export async function removeWorktree(
  workspacePath: string,
  worktreePath: string,
  branch?: string
): Promise<void> {
  await runGit(workspacePath, ["worktree", "remove", "--force", worktreePath]);
  if (branch && branch.startsWith("hivemind/")) {
    try {
      await runGit(workspacePath, ["branch", "-D", branch]);
    } catch {
      // ignore if branch already deleted
    }
  }
}
