import type { AgentConfig, SkillSummary, UsageSample } from "@hivemind/shared";
import type { ApprovalGate } from "../capabilities/approvalGate.js";
import type { SharedMcpHost } from "../capabilities/mcpHost.js";
import type { CompiledApiPrompt, CompiledCliDelta } from "../compiler/contextCompiler.js";
import type { LockManager } from "../workspace/lockManager.js";

export interface DriverCallbacks {
  onChunk: (chunk: string, kind: "text" | "thinking" | "tool" | "stderr") => void;
  onToolEvent?: (info: {
    toolName: string;
    args: Record<string, unknown>;
    output: string;
    filesChanged?: string[];
  }) => void;
}

export interface DriverResult {
  text: string;
  usage?: UsageSample;
  cliSessionId?: string;
  filesChanged?: string[];
}

export interface ApiRunContext {
  sessionId: string;
  agent: AgentConfig;
  compiled: CompiledApiPrompt;
  workspacePath: string;
  skills: SkillSummary[];
  lockManager: LockManager;
  mcpHost?: SharedMcpHost;
  approvalGate?: ApprovalGate;
  scopes?: string[];
  callbacks: DriverCallbacks;
}

export interface CliRunContext {
  agent: AgentConfig;
  delta: CompiledCliDelta;
  workspacePath: string;
  cliSessionId?: string;
  callbacks: DriverCallbacks;
}
