import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentAvailability, AgentConfig, CliPreset, McpServerStatus } from "@rebuttal/shared";

const execFileAsync = promisify(execFile);

const INSTALL_PACKAGES: Record<string, string> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  gemini: "@google/gemini-cli",
  qwen: "@qwen-code/qwen-code",
};

const INSTALL_HINTS: Record<string, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  gemini: "npm install -g @google/gemini-cli",
  qwen: "npm install -g @qwen-code/qwen-code",
  agy: "Install Antigravity CLI (agy) and add to PATH",
};

export async function installCliForAgent(agent: AgentConfig): Promise<{ ok: boolean; output: string }> {
  const pkg = agent.cliPreset ? INSTALL_PACKAGES[agent.cliPreset] : undefined;
  if (!pkg) {
    return {
      ok: false,
      output: `Auto-install is not supported for preset "${agent.cliPreset ?? agent.name}". Install it manually and click Scan.`,
    };
  }
  try {
    // Fix P0 #3: On Windows, execFile("npm.cmd") throws EINVAL on Node 22+/26 without shell.
    // Run npm-cli.js directly via process.execPath when available, else shell with fixed allowlisted pkg.
    const npmCliJs = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const { stdout, stderr } =
      process.platform === "win32" && fs.existsSync(npmCliJs)
        ? await execFileAsync(process.execPath, [npmCliJs, "install", "-g", pkg], {
            timeout: 180_000,
            maxBuffer: 4 * 1024 * 1024,
          })
        : await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "-g", pkg], {
            shell: process.platform === "win32",
            timeout: 180_000,
            maxBuffer: 4 * 1024 * 1024,
          });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join("\n").trim() || `Installed ${pkg}` };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `Failed to install ${pkg}: ${e.message ?? String(err)}\n${e.stderr ?? ""}`.trim(),
    };
  }
}

function candidateBinNames(cmd: string): string[] {
  if (process.platform === "win32") {
    if (/\.(exe|cmd|bat)$/i.test(cmd)) return [cmd];
    return [`${cmd}.exe`, `${cmd}.cmd`, `${cmd}.bat`, cmd];
  }
  return [cmd];
}

function searchCommonBinDirs(cmd: string): string | null {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    path.join(appData, "npm"),
    path.join(localAppData, "pnpm"),
    path.join(localAppData, "agy", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, "scoop", "shims"),
    path.join(home, ".npm-global", "bin"),
  ];

  const names = candidateBinNames(cmd);
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

export async function resolveCliExecutable(command: string, _preset?: CliPreset): Promise<string | null> {
  // Whole string first: an explicit path may contain spaces (e.g. C:\Program Files\...)
  const full = command.trim().replace(/^"(.*)"$/, "$1");
  if (/[\\/]/.test(full) && fs.existsSync(full)) return full;

  const cmd = full.split(/\s+/)[0];
  if (!cmd) return null;

  // 1. Direct explicit path
  if ((cmd.includes("/") || cmd.includes("\\")) && fs.existsSync(cmd)) {
    return cmd;
  }

  // 2. System PATH (where.exe / which)
  // Fix P0: On Windows, where.exe lists the extensionless bash shim first and .cmd/.exe second.
  // Prioritize .exe > .cmd > .bat so spawn() never fails with ENOENT on npm-installed CLIs.
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { timeout: 4000 });
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      if (process.platform === "win32") {
        const preferred =
          lines.find((l) => /\.exe$/i.test(l)) ??
          lines.find((l) => /\.cmd$/i.test(l)) ??
          lines.find((l) => /\.bat$/i.test(l)) ??
          lines[0];
        return preferred;
      }
      return lines[0];
    }
  } catch {
    // fall through to standard user bin directories
  }

  // 3. Standard user CLI bin directories (~/.local/bin, %APPDATA%\npm, pnpm, agy, etc.)
  return searchCommonBinDirs(cmd);
}

function isLocalBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(baseUrl.trim());
}

export async function checkAgentAvailability(
  agent: AgentConfig,
  mcpServers: McpServerStatus[] = []
): Promise<AgentAvailability> {
  const checkedAt = new Date().toISOString();

  if (agent.driver === "mcp") {
    const targetName = (agent.mcpServerName || agent.handle).toLowerCase();
    const server = mcpServers.find((s) => s.name.toLowerCase() === targetName);
    if (server?.connected) {
      return {
        agentId: agent.id,
        available: true,
        reason: `MCP server "${server.name}" connected (${server.toolCount} tools)`,
        checkedAt,
      };
    }
    return {
      agentId: agent.id,
      available: false,
      reason: `MCP server "${agent.mcpServerName || agent.handle}" not connected`,
      installHint: `Connect MCP server "${agent.mcpServerName || agent.handle}" in the MCP tab`,
      checkedAt,
    };
  }

  if (agent.driver === "cli") {
    const command = agent.cliCommand || agent.cliPreset || "";
    const resolved = await resolveCliExecutable(command, agent.cliPreset);
    if (resolved) {
      return {
        agentId: agent.id,
        available: true,
        reason: `Installed (${resolved})`,
        resolvedPath: resolved,
        checkedAt,
      };
    }
    const hint = INSTALL_HINTS[agent.cliPreset ?? ""] ?? `Install '${command}' and ensure it is on PATH`;
    return {
      agentId: agent.id,
      available: false,
      reason: `CLI '${command}' not found on PATH`,
      installHint: hint,
      checkedAt,
    };
  }

  // API driver
  if (agent.apiKey?.trim()) {
    return {
      agentId: agent.id,
      available: true,
      reason: `API key configured (${agent.model || agent.provider})`,
      checkedAt,
    };
  }

  const envCandidates = [
    agent.apiKeyEnv,
    agent.provider === "anthropic" ? "ANTHROPIC_API_KEY" : undefined,
    agent.provider === "openai" ? "OPENAI_API_KEY" : undefined,
    agent.provider === "gemini" ? "GEMINI_API_KEY" : undefined,
    agent.provider === "gemini" ? "GOOGLE_API_KEY" : undefined,
  ].filter((v): v is string => Boolean(v));

  for (const envName of envCandidates) {
    if (process.env[envName]?.trim()) {
      return {
        agentId: agent.id,
        available: true,
        reason: `Using env ${envName}`,
        checkedAt,
      };
    }
  }

  if (agent.provider === "openai-compatible" && isLocalBaseUrl(agent.baseUrl)) {
    return {
      agentId: agent.id,
      available: true,
      reason: `Local endpoint (${agent.baseUrl})`,
      checkedAt,
    };
  }

  return {
    agentId: agent.id,
    available: false,
    reason: `Missing API key${envCandidates[0] ? ` (${envCandidates[0]})` : ""}`,
    installHint: "Open Agent Settings (gear icon) and add your API key or local Base URL",
    checkedAt,
  };
}

export async function checkAllAgentsAvailability(
  agents: AgentConfig[],
  mcpServers: McpServerStatus[] = []
): Promise<AgentAvailability[]> {
  return Promise.all(agents.map((a) => checkAgentAvailability(a, mcpServers)));
}
