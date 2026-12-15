import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentAvailability, AgentConfig, McpServerStatus } from "@hivemind/shared";

const execFileAsync = promisify(execFile);

const INSTALL_HINTS: Record<string, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  gemini: "npm install -g @google/gemini-cli",
  qwen: "npm install -g @qwen-code/qwen-code",
  agy: "Install Antigravity CLI (agy) and add to PATH",
};

async function findExecutableOnPath(command: string): Promise<string | null> {
  const cmd = command.trim().split(/\s+/)[0];
  if (!cmd) return null;
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { timeout: 4000 });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstLine || null;
  } catch {
    return null;
  }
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
    const resolved = await findExecutableOnPath(command);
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
