import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WORKSPACE_DIR = ".rebuttal";

// Skills and mcp.json in the same folder are not listed: a team may want to commit those
const IGNORED = `# Written by RebuttalStudio so the chat log and agent worktrees never end up in a commit
/.gitignore
/thread.md
/worktrees/
`;

/** Create the app's folder in a workspace and keep what the app writes there out of Git. */
export function ensureWorkspaceDir(workspacePath: string): string {
  const dir = path.join(workspacePath, WORKSPACE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const ignoreFile = path.join(dir, ".gitignore");
  // An existing file is the user's own and stays as it is
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, IGNORED, "utf8");
  return dir;
}

/** Folder with the user's conversations and settings. */
export const studioDataDir = () => path.join(os.homedir(), ".rebuttal-studio");

/** The conversation database. Version 0.4.0 stored it under another name, so that file is renamed first. */
export function studioDbPath(): string {
  const current = path.join(studioDataDir(), "rebuttal.db");
  const old = path.join(studioDataDir(), "hivemind.db");
  if (fs.existsSync(current) || !fs.existsSync(old)) return current;
  try {
    fs.renameSync(old, current);
  } catch {
    return old; // Still open in another copy of the app: use it as it is and try again next time
  }
  // Recent messages may still be in SQLite's write-ahead log
  for (const ext of ["-wal", "-shm"]) if (fs.existsSync(old + ext)) fs.renameSync(old + ext, current + ext);
  return current;
}
