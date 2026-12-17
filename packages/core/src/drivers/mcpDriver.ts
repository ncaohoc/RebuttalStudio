import type { AgentConfig } from "@rebuttal/shared";
import type { SharedMcpHost } from "../capabilities/mcpHost.js";
import type { CompiledCliDelta } from "../compiler/contextCompiler.js";
import type { DriverCallbacks, DriverResult } from "./types.js";

export interface McpAgentRunContext {
  agent: AgentConfig;
  delta: CompiledCliDelta;
  workspacePath: string;
  mcpHost: SharedMcpHost;
  callbacks: DriverCallbacks;
}

export async function runMcpAgent(ctx: McpAgentRunContext): Promise<DriverResult> {
  const servers = ctx.mcpHost.listStatuses();
  const preferredServer = ctx.agent.mcpServerName?.trim() || ctx.agent.handle;
  const server = servers.find(
    (s) => s.connected && s.name.toLowerCase() === preferredServer.toLowerCase()
  );

  if (!server) {
    throw new Error(
      `No connected MCP server named "${preferredServer}" for ${ctx.agent.name}. Connect it in the MCP tab or switch transport to CLI.`
    );
  }

  const preferredTool = ctx.agent.mcpToolName?.trim();
  const tool =
    (preferredTool
      ? server.tools.find((t) => t.name === preferredTool)
      : server.tools.find((t) => /chat|prompt|ask|run|codex|claude|agent|complete/i.test(t.name))) ??
    server.tools[0];

  if (!tool) {
    throw new Error(`Connected MCP server "${server.name}" exposes no callable tools.`);
  }

  const promptArg = ctx.agent.mcpPromptArg?.trim() || "prompt";
  const args: Record<string, unknown> = {
    [promptArg]: ctx.delta.promptText,
    cwd: ctx.workspacePath,
  };

  ctx.callbacks.onChunk(`[mcp:${server.name}/${tool.name}] Dispatching via MCP...\n`, "tool");
  const output = await ctx.mcpHost.callQualifiedTool(tool.qualifiedName, args);
  ctx.callbacks.onChunk(output, "text");

  return {
    text: output.trim() || "(MCP agent completed with no text output)",
    usage: {
      inputTokens: Math.ceil(ctx.delta.promptText.length / 4),
      outputTokens: Math.ceil(output.length / 4),
    },
  };
}
