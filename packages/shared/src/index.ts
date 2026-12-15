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
  };
}

export type DriverKind = "api" | "cli";
export type ApiProvider = "openai" | "anthropic" | "gemini" | "openai-compatible";
export type CliPreset = "claude" | "codex" | "gemini" | "qwen" | "agy" | "custom";

export interface AgentConfig {
  id: string;
  name: string;
  handle: string; // e.g. "claude", "codex", "gemini" -> @claude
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
  // Shared
  systemPrompt?: string;
  quotaCeilingTokens?: number; // User-defined rolling window ceiling for % remaining
  quotaCeilingUsd?: number; // User-defined budget ceiling for API agents
  quotaWindowHours?: number; // e.g. 5 for Claude Pro/Max, 24 for daily
}

export interface AgentRuntimeState {
  agentId: string;
  status: "idle" | "working" | "error";
  currentTask?: string;
  activeScopes?: string[];
  lastError?: string;
  lastSeenSeqId: number;
}

export interface SessionInfo {
  id: string;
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
  windowHours: number;
  windowInputTokens: number;
  windowOutputTokens: number;
  windowCacheReadTokens: number;
  windowTotalTokens: number;
  windowCostUsd: number;
  windowRequests: number;
  totalSessionTokens: number;
  totalSessionCostUsd: number;
  quotaCeilingTokens?: number;
  quotaCeilingUsd?: number;
  remainingPercent?: number; // 0-100
  rateLimitRemainingTokens?: number;
  rateLimitResetAt?: string;
  lastUpdatedAt?: string;
}

export interface FileLockInfo {
  id: string;
  agentId: string;
  agentName: string;
  pattern: string; // file path or glob
  mode: "read" | "write";
  acquiredAt: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  source: string;
}

export interface MentionTarget {
  agentId: string;
  prompt: string;
  scopes?: string[];
}

export interface SendMessageRequest {
  sessionId: string;
  content: string;
  visibility?: EventVisibility;
  targetAgentIds?: string[];
  scopesByAgent?: Record<string, string[]>;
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
  | { type: "usage_updated"; summaries: AgentUsageSummary[] };
