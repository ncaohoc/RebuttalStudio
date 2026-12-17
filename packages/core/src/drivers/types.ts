import type { AgentConfig, GitPermission, QuotaWindow, SkillSummary, UsageSample } from "@rebuttal/shared";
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
  quotaWindows?: QuotaWindow[];
  contextWindow?: number; // Tokens the model can read at once, when the CLI reports it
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
  attachedPaths?: string[];
  readOnly?: boolean; // Offer only the tools that cannot change anything
  signal?: AbortSignal;
  callbacks: DriverCallbacks;
}

export interface CliRunContext {
  agent: AgentConfig;
  delta: CompiledCliDelta;
  workspacePath: string;
  cliSessionId?: string;
  readOnly?: boolean; // Run with the CLI's own flags that prevent file edits (claude, agy, codex)
  gitPermission?: GitPermission; // Git commands allowed without asking; default "view"
  signal?: AbortSignal;
  callbacks: DriverCallbacks;
}
