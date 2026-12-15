export type EventType =
  | "user_message"
  | "agent_message"
  | "tool_call"
  | "tool_result"
  | "file_diff"
  | "checkpoint_summary"
  | "system_note";

export type EventVisibility = "shared" | "private";

export interface CanonicalEvent {
  seqId: number;
  sessionId: string;
  timestamp: string;
  actorId: string; // "user" | "gemini-web" | agent.id
  actorName: string;
  type: EventType;
  content: string;
  visibility: EventVisibility;
  targetAgentId?: string;
  metadata?: {
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    filesChanged?: string[];
    rawThinking?: string;
    worktreeBranch?: string;
    scopeGlobs?: string[];
    usage?: UsageSample;
    compactedUpToSeqId?: number;
  };
}

export type DriverKind = "api" | "cli" | "mcp";
export type DispatchTransport = "auto" | "cli" | "mcp";
export type ApiProvider = "openai" | "anthropic" | "gemini" | "openai-compatible";
export type CliPreset = "claude" | "codex" | "gemini" | "qwen" | "agy" | "custom";
export type ApprovalPolicy = "auto" | "ask";

export interface AgentConfig {
  id: string;
  name: string;
  handle: string;
  color: string;
  enabled: boolean;
  driver: DriverKind;
  // API fields
  provider?: ApiProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  // CLI fields
  cliPreset?: CliPreset;
  cliCommand?: string;
  cliArgs?: string[];
  // MCP Agent fields (when calling agent via MCP)
  mcpServerName?: string;
  mcpToolName?: string;
  mcpPromptArg?: string; // default "prompt"
  // Shared
  systemPrompt?: string;
  quotaCeilingTokens?: number;
  quotaCeilingUsd?: number;
  quotaWindowHours?: number;
}

export interface AgentAvailability {
  agentId: string;
  available: boolean;
  reason: string; // e.g. "Found: C:\...\claude.cmd" or "CLI 'claude' not found on PATH" or "Missing OPENAI_API_KEY"
  resolvedPath?: string;
  installHint?: string;
  checkedAt: string;
}

export interface AgentRuntimeState {
  agentId: string;
  status: "idle" | "working" | "waiting_approval" | "error";
  currentTask?: string;
  activeScopes?: string[];
  lastError?: string;
  lastSeenSeqId: number;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  sessionCount?: number;
}

export interface SessionInfo {
  id: string;
  projectId?: string;
  title: string;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface UsageSample {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  rateLimitRemainingTokens?: number;
  rateLimitRemainingRequests?: number;
  rateLimitResetAt?: string;
}

export interface AgentUsageSummary {
  agentId: string;
  agentName: string;
  driver: DriverKind;
  available: boolean;
  source: "studio" | "local_cli_logs" | "combined";
  windowHours: number;
  windowInputTokens: number;
  windowOutputTokens: number;
  windowCacheReadTokens: number;
  windowTotalTokens: number;
  windowCostUsd: number;
  windowRequests: number;
  localCliTokens: number;
  totalSessionTokens: number;
  totalSessionCostUsd: number;
  quotaCeilingTokens?: number;
  quotaCeilingUsd?: number;
  remainingPercent?: number; // Only present when available && ceiling configured
  rateLimitRemainingTokens?: number;
  rateLimitResetAt?: string;
  lastUpdatedAt?: string;
}

export interface FileLockInfo {
  id: string;
  agentId: string;
  agentName: string;
  pattern: string;
  mode: "read" | "write";
  acquiredAt: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  source: string;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface McpToolInfo {
  serverName: string;
  name: string;
  qualifiedName: string; // mcp__<server>__<tool>
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  name: string;
  command: string;
  connected: boolean;
  toolCount: number;
  tools: McpToolInfo[];
  error?: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  agentId: string;
  agentName: string;
  toolName: string;
  args: Record<string, unknown>;
  createdAt: string;
  status: "pending" | "approved" | "rejected";
}

export interface WorktreeInfo {
  name: string;
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  changedFiles: number;
}

export interface SendMessageRequest {
  sessionId: string;
  content: string;
  visibility?: EventVisibility;
  targetAgentIds?: string[];
  scopesByAgent?: Record<string, string[]>;
  useWorktrees?: boolean;
  transport?: DispatchTransport;
}

export interface ImportExternalReplyRequest {
  sessionId: string;
  actorId?: string;
  actorName?: string;
  content: string;
  visibility: EventVisibility;
}

export type ServerWsMessage =
  | { type: "event_created"; event: CanonicalEvent }
  | { type: "event_updated"; event: CanonicalEvent }
  | { type: "agent_state"; state: AgentRuntimeState }
  | { type: "availability_updated"; availability: AgentAvailability[] }
  | {
      type: "agent_stream_chunk";
      sessionId: string;
      agentId: string;
      agentName: string;
      runId: string;
      chunk: string;
      kind: "text" | "thinking" | "tool" | "stderr";
    }
  | {
      type: "agent_stream_done";
      sessionId: string;
      agentId: string;
      runId: string;
      event?: CanonicalEvent;
      error?: string;
    }
  | { type: "locks_updated"; locks: FileLockInfo[] }
  | { type: "usage_updated"; summaries: AgentUsageSummary[] }
  | { type: "approval_requested"; approval: ApprovalRequest }
  | { type: "approval_resolved"; approval: ApprovalRequest }
  | { type: "mcp_updated"; servers: McpServerStatus[] };
