import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WORKSPACE_DIR = ".rebuttal";
/** Name used before the app was renamed. Still read, never written. */
export const LEGACY_WORKSPACE_DIR = ".hivemind";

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
  // The old folder may still hold a chat log and worktrees
  for (const d of [dir, path.join(workspacePath, LEGACY_WORKSPACE_DIR)]) {
    const ignoreFile = path.join(d, ".gitignore");
    // An existing file is the user's own and stays as it is
    if (fs.existsSync(d) && !fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, IGNORED, "utf8");
  }
  return dir;
}

const dataDir = () => path.join(os.homedir(), ".rebuttal-studio");
const legacyDataDir = () => path.join(os.homedir(), ".hivemind-studio");

/** Folder with the user's conversations and settings; the old one for as long as it could not be renamed. */
export function studioDataDir(): string {
  return !fs.existsSync(dataDir()) && fs.existsSync(legacyDataDir()) ? legacyDataDir() : dataDir();
}

/** Rename the data folder from before the app was renamed. Call before opening the database. */
export function migrateStudioDataDir(): void {
  if (studioDataDir() !== legacyDataDir()) return;
  try {
    fs.renameSync(legacyDataDir(), dataDir());
  } catch {
    // In use, e.g. by an older version that is still open: keep using it and try again next time
  }
}

/** The chat folder stored in the database before the data folder was renamed, when it has moved since. */
export function movedChatDir(): { from: string; to: string } | null {
  const from = path.join(legacyDataDir(), "chat-chit");
  const to = path.join(dataDir(), "chat-chit");
  return !fs.existsSync(from) && fs.existsSync(to) ? { from, to } : null;
}
