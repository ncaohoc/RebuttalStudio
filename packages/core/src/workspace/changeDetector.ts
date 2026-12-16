import fs from "node:fs";
import path from "node:path";
import { runGit } from "./worktreeManager.js";

export interface WorkspaceSnapshot {
  head: string;
  dirty: Map<string, string>; // uncommitted path -> size and modification time
}

/** Records the uncommitted files of a Git workspace; null when it is not a Git repository. */
export async function takeWorkspaceSnapshot(cwd: string): Promise<WorkspaceSnapshot | null> {
  try {
    const prefix = (await runGit(cwd, ["rev-parse", "--show-prefix"])).trim();
    const head = (await runGit(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).catch(() => "")).trim();
    const status = await runGit(cwd, ["status", "--porcelain", "-z", "-uall", "--no-renames", "--", "."]);
    const dirty = new Map<string, string>();
    for (const entry of status.split("\0").filter(Boolean)) {
      const rel = entry.slice(3 + prefix.length);
      if (/^\.(rebuttal|hivemind)\/worktrees\//.test(rel)) continue;
      const stat = fs.statSync(path.join(cwd, rel), { throwIfNoEntry: false });
      dirty.set(rel, stat ? `${stat.size}:${stat.mtimeMs}` : "deleted");
    }
    return { head, dirty };
  } catch {
    return null;
  }
}

/**
 * Files added, edited or deleted since `before`, whether or not they were committed meanwhile.
 * With `ignoreCommitted`, changes that arrived through Git itself (a pull, commit or branch switch) are left out.
 */
export async function listChangedSince(
  cwd: string,
  before: WorkspaceSnapshot | null,
  ignoreCommitted = false
): Promise<string[]> {
  const after = before && (await takeWorkspaceSnapshot(cwd));
  if (!before || !after) return [];
  const changed = new Set<string>();
  const committed = new Set<string>();
  if (before.head && before.head !== after.head) {
    const diff = await runGit(cwd, [
      "diff", "--name-only", "-z", "--no-renames", "--relative", before.head, after.head,
    ]);
    for (const file of diff.split("\0").filter(Boolean)) committed.add(file);
  }
  for (const [file, signature] of after.dirty) {
    if (before.dirty.get(file) !== signature) changed.add(file);
  }
  for (const file of before.dirty.keys()) {
    if (!after.dirty.has(file) && !(ignoreCommitted && committed.has(file))) changed.add(file);
  }
  if (!ignoreCommitted) for (const file of committed) changed.add(file);
  return Array.from(changed).sort();
}
