import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorktreeInfo } from "@hivemind/shared";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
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

export async function createWorktree(workspacePath: string, name: string): Promise<WorktreeInfo> {
  if (!(await isGitRepo(workspacePath))) {
    throw new Error(`Workspace is not a Git repository: ${workspacePath}`);
  }
  const safeName = name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 32) || "agent";
  const suffix = Date.now().toString(36).slice(-4);
  const branch = `hivemind/${safeName}-${suffix}`;
  const wtRoot = path.join(workspacePath, ".hivemind", "worktrees");
  fs.mkdirSync(wtRoot, { recursive: true });
  const wtPath = path.join(wtRoot, `${safeName}-${suffix}`);

  await runGit(workspacePath, ["worktree", "add", "-b", branch, wtPath]);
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
  const mergeOut = await runGit(workspacePath, ["merge", "--no-ff", branch, "-m", `Merge ${branch} via HiveMindStudio`]);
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
