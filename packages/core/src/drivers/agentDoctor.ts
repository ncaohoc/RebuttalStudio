import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentAvailability, AgentConfig, CliPreset, McpServerStatus } from "@hivemind/shared";

const execFileAsync = promisify(execFile);

const INSTALL_HINTS: Record<string, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  gemini: "npm install -g @google/gemini-cli",
  qwen: "npm install -g @qwen-code/qwen-code",
  agy: "Install Antigravity CLI (agy) and add to PATH",
};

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

function searchIdeExtensionBinary(preset?: CliPreset): string | null {
  if (preset !== "claude" && preset !== "codex") return null;
  const home = os.homedir();
  const extRoots = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".cursor", "extensions"),
    path.join(home, ".antigravity", "extensions"),
  ];

  const binName = process.platform === "win32" ? `${preset}.exe` : preset;
  const prefix = preset === "claude" ? "anthropic.claude-code-" : "openai.chatgpt-";

  for (const root of extRoots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[];
    try {
      entries = fs
        .readdirSync(root)
        .filter((e) => e.toLowerCase().startsWith(prefix))
        .sort()
        .reverse(); // newest version first
    } catch {
      continue;
    }

    for (const dirName of entries) {
      const candidates = [
        path.join(root, dirName, "resources", "native-binary", binName),
        path.join(root, dirName, "bin", "windows-x86_64", binName),
        path.join(root, dirName, "bin", binName),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return null;
}

export async function resolveCliExecutable(command: string, preset?: CliPreset): Promise<string | null> {
  const cmd = command.trim().split(/\s+/)[0];
  if (!cmd) return null;

  // 1. Direct explicit path
  if ((cmd.includes("/") || cmd.includes("\\")) && fs.existsSync(cmd)) {
    return cmd;
  }

  // 2. System PATH (where.exe / which)
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { timeout: 4000 });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) return firstLine;
  } catch {
    // fall through to well-known directories
  }

  // 3. Common user bin directories
  const fromCommon = searchCommonBinDirs(cmd);
  if (fromCommon) return fromCommon;

  // 4. Bundled IDE extension binaries (VS Code / Cursor / Antigravity)
  const fromExt = searchIdeExtensionBinary(preset);
  if (fromExt) return fromExt;

  return null;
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
