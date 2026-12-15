import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { LockManager } from "../workspace/lockManager.js";
import { isPathInside } from "../workspace/pathGuard.js";

const execAsync = promisify(exec);

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const WORKSPACE_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read the contents of a file inside the workspace, or of a file the user attached.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the workspace, or full path of an attached file." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file inside the workspace (checked against parallel Scope & File Locks).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the workspace." },
        content: { type: "string", description: "Full file contents to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_files",
    description: "List files and directories inside a relative directory in the workspace.",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Relative directory path (default '.'), or full path of an attached folder." },
      },
    },
  },
  {
    name: "run_command",
    description: "Execute a shell command in the workspace directory.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
      },
      required: ["command"],
    },
  },
];

export async function executeWorkspaceTool(params: {
  toolName: string;
  args: Record<string, unknown>;
  workspacePath: string;
  agentId: string;
  agentName: string;
  lockManager: LockManager;
  assignedScopes?: string[];
  attachedPaths?: string[]; // Files and folders the user attached; readable even outside the workspace
}): Promise<{ output: string; filesChanged?: string[] }> {
  const { toolName, args, workspacePath, agentId, agentName, lockManager, assignedScopes } = params;
  const canRead = (abs: string) =>
    [workspacePath, ...(params.attachedPaths ?? [])].some((root) => isPathInside(root, abs));

  if (toolName === "read_file") {
    const rel = String(args.path ?? "");
    const abs = path.resolve(workspacePath, rel);
    if (!canRead(abs)) {
      return { output: "Error: Path escapes workspace." };
    }
    if (!fs.existsSync(abs)) {
      return { output: `Error: File not found: ${rel}` };
    }
    const content = fs.readFileSync(abs, "utf8");
    return { output: content.slice(0, 24_000) };
  }

  if (toolName === "write_file") {
    const rel = String(args.path ?? "");
    const content = String(args.content ?? "");
    const abs = path.resolve(workspacePath, rel);
    const check = lockManager.checkWriteAllowed({
      workspacePath,
      targetAbsPath: abs,
      agentId,
      assignedScopes,
    });
    if (!check.ok) {
      return { output: `LOCK REJECTED: ${check.reason}` };
    }

    const acquired = lockManager.acquire({
      agentId,
      agentName,
      pattern: check.relPath,
      mode: "write",
    });
    if (!acquired.ok) {
      return {
        output: `LOCK CONFLICT: "${check.relPath}" is locked by ${acquired.conflictWith.agentName}.`,
      };
    }

    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      return {
        output: `Wrote ${content.length} bytes to ${check.relPath}`,
        filesChanged: [check.relPath],
      };
    } finally {
      lockManager.release(acquired.lockId);
    }
  }

  if (toolName === "list_files") {
    const rel = String(args.dir ?? ".");
    const abs = path.resolve(workspacePath, rel);
    if (!canRead(abs)) {
      return { output: "Error: Path escapes workspace." };
    }
    if (!fs.existsSync(abs)) {
      return { output: `Error: Directory not found: ${rel}` };
    }
    const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 150);
    return {
      output: entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n"),
    };
  }

  if (toolName === "run_command") {
    const command = String(args.command ?? "");
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: workspacePath,
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const combined = [stdout, stderr].filter(Boolean).join("\n--- STDERR ---\n");
      return { output: combined.slice(0, 16_000) || "(exit 0, no output)" };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        output: `Command failed: ${e.message ?? String(err)}\n${e.stdout ?? ""}\n${e.stderr ?? ""}`.slice(
          0,
          16_000
        ),
      };
    }
  }

  return { output: `Unknown tool: ${toolName}` };
}
