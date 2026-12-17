export type EventType =
  | "user_message"
  | "agent_message"
  | "tool_call"
  | "tool_result"
  | "file_diff"
  | "checkpoint_summary"
  | "system_note";

export type EventVisibility = "shared" | "private";

export interface AttachmentInfo {
  path: string;
  name: string;
  kind: "file" | "folder";
  isImage?: boolean;
  previewDataUrl?: string;
}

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
    attachments?: AttachmentInfo[];
    outputFiles?: AttachmentInfo[]; // Files the agent changed or linked to, previewable next to its reply
    debate?: DebateTurn; // Set on messages that belong to a debate
    questions?: AgentQuestion[]; // Asked at the end of an agent's reply, shown as a form
    answersSeqId?: number; // On a user message: the reply whose questions it answers
    isolatedRun?: boolean; // Delegated task that ran outside the agent's own CLI conversation
  };
}

export interface AgentQuestion {
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

export interface DebateTurn {
  phase: "opening" | "rebuttal" | "conclusion";
  round?: number; // Rebuttal round, from 1
}

export type DriverKind = "api" | "cli" | "mcp";
export type DispatchTransport = "auto" | "cli" | "mcp";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type ApiProvider = "openai" | "anthropic" | "gemini" | "openai-compatible";
export type CliPreset = "claude" | "codex" | "gemini" | "qwen" | "agy" | "custom";
export type ApprovalPolicy = "auto" | "ask";
/** What CLI agents may do with Git: only look, also pull and commit, or also push and open pull requests. */
export type GitPermission = "view" | "sync" | "full";

export interface AgentConfig {
  id: string;
  name: string;
  handle: string;
  color: string;
  enabled: boolean;
  userDisabled?: boolean; // Set by the server when the user turns the agent off; blocks auto-enable on scan
  isManager?: boolean; // Lead agent that receives unmentioned prompts first and delegates to workers
  driver: DriverKind;
  // API fields
  provider?: ApiProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  hasApiKey?: boolean; // Masked indicator returned by server instead of raw apiKey
  apiKeyEnv?: string;
  // CLI fields
  cliPreset?: CliPreset;
  cliCommand?: string;
  cliArgs?: string[];
  // MCP Agent fields (when calling agent via MCP)
  mcpServerName?: string;
  mcpToolName?: string;
  mcpPromptArg?: string;
  // Shared & Quota/Plan
  systemPrompt?: string;
  roleFlag?: string; // Default role badge (overridden per-project in ProjectAgentRole)
  effort?: EffortLevel;
  // Set when this config is a room member running on top of an installed agent
  baseAgentId?: string;
  scopes?: string[];
  planLabel?: string; // e.g. "Max", "Pro", "Plus", "Free"
  quotaCeilingTokens?: number;
  quotaCeilingUsd?: number;
  quotaWindowHours?: number;
}

/** An agent in a chat room. The same installed agent can take part several times. */
export interface RoomMember {
  id: string;
  agentId: string; // The installed agent it runs on
  name: string;
  handle: string; // Unique in the room, for @mentions
  color: string;
  avatar?: number; // Position in the web app's avatars.webp, 0-15
  model?: string; // Empty: the agent's default
  effort?: EffortLevel;
  role?: string;
  scopes?: string[]; // Files it is responsible for
  isLead?: boolean; // Receives messages that name nobody, and splits the work
}

export interface Lineup {
  members: RoomMember[];
  custom: boolean; // false: follows the agents enabled in the Roster, until someone edits it
}

export interface ModelOption {
  id: string;
  label: string;
  efforts?: EffortLevel[]; // Levels this model accepts; absent: the CLI's usual ones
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
  managerAgentId?: string;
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

export interface QuotaWindow {
  kind: "five_hour" | "weekly" | "other";
  label?: string; // e.g. "Gemini Models · 5h", "Claude & GPT · Weekly"
  windowMinutes?: number;
  usedPercent?: number; // 0-100+
  resetsAt?: string; // ISO UTC
}

export interface AccountQuota {
  agentId: string;
  planLabel?: string;
  windows: QuotaWindow[];
  source: "provider" | "manual_estimate" | "unavailable";
  observedAt?: string;
}

export interface AgentUsageSummary {
  agentId: string;
  agentName: string;
  driver: DriverKind;
  available: boolean;
  source: "studio" | "local_cli_logs" | "combined";
  planLabel?: string;
  quota?: AccountQuota;
  windowHours: number;
  windowInputTokens: number;
  windowOutputTokens: number;
  windowCacheReadTokens: number;
  windowTotalTokens: number;
  windowCostUsd: number | null; // null = pricing unknown for model
  windowRequests: number;
  localCliTokens: number;
  weeklyTokens: number;
  totalSessionTokens: number;
  totalSessionCostUsd: number | null;
  quotaCeilingTokens?: number;
  quotaCeilingUsd?: number;
  usedPercent?: number; // Unified "% used" (0-100)
  remainingPercent?: number; // Kept for backwards compatibility
  rateLimitRemainingTokens?: number;
  rateLimitResetAt?: string;
  lastUpdatedAt?: string;
}

export interface ProjectAgentRole {
  projectId: string;
  agentId: string;
  roleFlag: string;
  model?: string;
  effort?: EffortLevel;
  scopes?: string[];
  source?: "user" | "manager"; // Who configured it; Manager suggestions never overwrite the user's choice
  updatedAt: string;
}

export interface DelegationTask {
  agent: string; // handle or id
  task: string;
  roleFlag?: string;
  model?: string;
  effort?: EffortLevel;
  scopes?: string[];
  context?: string; // Manager-curated context snippet specifically for this worker
  contextSeqIds?: number[]; // Specific Blackboard event seqIds to forward to this worker
  files?: string[]; // Specific workspace file paths to attach only for this worker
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

export interface GitStatus {
  branch: string; // "(detached)" when no branch is checked out
  upstream?: string;
  ahead?: number; // Absent without an upstream branch
  behind?: number;
  changed: number; // Tracked files with uncommitted changes
  untracked: number;
  conflicted: number;
  lastFetchAt?: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  url: string;
  branch: string;
  author: string;
  status: "merged" | "closed" | "draft" | "changes_requested" | "approved" | "review_required" | "open";
  checks?: "passed" | "failed" | "pending";
}

export interface PullRequestList {
  pullRequests: PullRequestInfo[];
  error?: string; // Why the list could not be loaded, ready to show
}

/** How long a room's conversation may get, set by the member that can read the least. */
export interface RoomContextInfo {
  maxLimit: number; // Highest value for SendMessageRequest.contextLimit
  handle: string; // That member
  window: number; // Tokens it can read at once
}

export interface SendMessageRequest {
  sessionId: string;
  content: string;
  visibility?: EventVisibility;
  targetAgentIds?: string[];
  scopesByAgent?: Record<string, string[]>;
  useWorktrees?: boolean;
  debateRounds?: number; // Rebuttal rounds (1-3) when several agents are called; 0 or absent: no debate
  contextLimit?: number; // Summarize the room once its context reaches this many tokens; 0 or absent: never
  transport?: DispatchTransport;
  attachments?: AttachmentInfo[];
  answersSeqId?: number; // Answers the questions of this reply; set targetAgentIds to its author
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
      agentName: string;
      runId: string;
      event?: CanonicalEvent;
      error?: string;
    }
  | { type: "locks_updated"; locks: FileLockInfo[] }
  | { type: "usage_updated"; summaries: AgentUsageSummary[] }
  | { type: "approval_requested"; approval: ApprovalRequest }
  | { type: "approval_resolved"; approval: ApprovalRequest }
  | { type: "mcp_updated"; servers: McpServerStatus[] };

/** Roughly how many tokens a text takes: about 4 English letters each, but one per accented or Asian letter. */
export function estimateTokens(text: string): number {
  const wide = text.match(/[^\x00-\x7f]/g)?.length ?? 0;
  return Math.ceil((text.length - wide) / 4 + wide);
}

/** What agents still read of a conversation: the latest summary, then everything it does not cover. */
export function sinceLastSummary(events: CanonicalEvent[]): CanonicalEvent[] {
  const summary = events.filter((e) => e.type === "checkpoint_summary").at(-1);
  if (!summary) return events;
  const upTo = summary.metadata?.compactedUpToSeqId ?? summary.seqId;
  const rest = events.filter((e) => e.type !== "checkpoint_summary");
  return [
    // A summary is written from shared messages only, so private ones stay as they are
    ...rest.filter((e) => e.seqId <= upTo && e.visibility === "private"),
    summary,
    ...rest.filter((e) => e.seqId > upTo),
  ];
}

/** Estimated size of the shared conversation that every agent in a room reads. */
export const roomContextTokens = (events: CanonicalEvent[]): number =>
  sinceLastSummary(events)
    .filter((e) => e.visibility === "shared")
    .reduce((sum, e) => sum + estimateTokens(e.type === "tool_result" ? e.content.slice(0, 400) : e.content), 0);
