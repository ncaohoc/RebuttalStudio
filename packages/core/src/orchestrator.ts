import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  AgentAvailability,
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  ApprovalPolicy,
  ApprovalRequest,
  CanonicalEvent,
  DispatchTransport,
  EventVisibility,
  FileLockInfo,
  ImportExternalReplyRequest,
  McpServerConfig,
  McpServerStatus,
  ProjectInfo,
  SendMessageRequest,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
  WorktreeInfo,
} from "@hivemind/shared";
import { ApprovalGate } from "./capabilities/approvalGate.js";
import { SharedMcpHost } from "./capabilities/mcpHost.js";
import { discoverSkills } from "./capabilities/skillsLoader.js";
import {
  buildCompactionSummary,
  buildGeminiContextBrief,
  compileDeltaForCliAgent,
  compileForApiAgent,
} from "./compiler/contextCompiler.js";
import {
  checkAgentAvailability,
  checkAllAgentsAvailability,
  installCliForAgent,
} from "./drivers/agentDoctor.js";
import { runApiAgent } from "./drivers/apiDriver.js";
import { runCliAgent } from "./drivers/cliDriver.js";
import { runMcpAgent } from "./drivers/mcpDriver.js";
import { EventStore } from "./store/eventStore.js";
import { UsageTracker } from "./usage/usageTracker.js";
import { LockManager } from "./workspace/lockManager.js";
import {
  createWorktree,
  getWorktreeDiff,
  listWorktrees,
  mergeWorktree,
  removeWorktree,
} from "./workspace/worktreeManager.js";

export const DEFAULT_AGENTS: AgentConfig[] = [
  {
    id: "claude-cli",
    name: "Claude Code",
    handle: "claude",
    color: "#f59e0b",
    enabled: false,
    driver: "cli",
    cliPreset: "claude",
    cliCommand: "claude",
    quotaWindowHours: 5,
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    handle: "codex",
    color: "#10b981",
    enabled: false,
    driver: "cli",
    cliPreset: "codex",
    cliCommand: "codex",
    quotaWindowHours: 5,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    handle: "gemini",
    color: "#38bdf8",
    enabled: false,
    driver: "cli",
    cliPreset: "gemini",
    cliCommand: "gemini",
    quotaWindowHours: 24,
  },
  {
    id: "qwen-cli",
    name: "Qwen Code",
    handle: "qwen",
    color: "#6366f1",
    enabled: false,
    driver: "cli",
    cliPreset: "qwen",
    cliCommand: "qwen",
    quotaWindowHours: 24,
  },
  {
    id: "agy-cli",
    name: "Antigravity",
    handle: "agy",
    color: "#ec4899",
    enabled: false,
    driver: "cli",
    cliPreset: "agy",
    cliCommand: "agy",
    quotaWindowHours: 5,
  },
  {
    id: "openai-api",
    name: "OpenAI API",
    handle: "gpt",
    color: "#a855f7",
    enabled: false,
    driver: "api",
    provider: "openai",
    model: "gpt-4o-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    quotaWindowHours: 24,
  },
  {
    id: "anthropic-api",
    name: "Claude API",
    handle: "claude-api",
    color: "#fb923c",
    enabled: false,
    driver: "api",
    provider: "anthropic",
    model: "claude-sonnet-4-20250514",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    quotaWindowHours: 24,
  },
];

export class HiveOrchestrator extends EventEmitter {
  public readonly store: EventStore;
  public readonly usageTracker: UsageTracker;
  public readonly lockManager: LockManager;
  public readonly mcpHost: SharedMcpHost;
  public readonly approvalGate: ApprovalGate;
  private runtimeStates = new Map<string, AgentRuntimeState>();
  private availabilityMap = new Map<string, AgentAvailability>();

  constructor(dbPath: string) {
    super();
    this.store = new EventStore(dbPath);
    this.usageTracker = new UsageTracker(this.store);
    this.lockManager = new LockManager((locks) => {
      this.broadcast({ type: "locks_updated", locks });
    });
    this.mcpHost = new SharedMcpHost(undefined, (servers) => {
      this.broadcast({ type: "mcp_updated", servers });
    });
    this.approvalGate = new ApprovalGate({
      onRequested: (approval) => this.broadcast({ type: "approval_requested", approval }),
      onResolved: (approval) => this.broadcast({ type: "approval_resolved", approval }),
    });

    const existingIds = new Set(this.store.listAgents().map((a) => a.id));
    for (const agent of DEFAULT_AGENTS) {
      if (!existingIds.has(agent.id)) {
        this.store.upsertAgent(agent);
      }
    }
  }

  async init(): Promise<void> {
    await this.mcpHost.syncAndConnect();
    await this.refreshAvailability(true);
  }

  private broadcast(msg: ServerWsMessage): void {
    this.emit("ws", msg);
  }

  // --- Availability Doctor (only installed/configured agents can be enabled) ---
  async refreshAvailability(autoEnableDetected = false): Promise<AgentAvailability[]> {
    const agents = this.store.listAgents();
    const results = await checkAllAgentsAvailability(agents, this.mcpHost.listStatuses());
    for (const r of results) {
      this.availabilityMap.set(r.agentId, r);
      const agent = agents.find((a) => a.id === r.agentId);
      if (!agent) continue;
      if (!r.available && agent.enabled) {
        // Force-disable agents that are not installed / not configured
        this.store.upsertAgent({ ...agent, enabled: false });
      } else if (autoEnableDetected && r.available && !agent.enabled && agent.driver === "cli") {
        // Auto-enable detected installed CLIs on startup
        this.store.upsertAgent({ ...agent, enabled: true });
      }
    }
    this.broadcast({ type: "availability_updated", availability: results });
    return results;
  }

  listAvailability(): AgentAvailability[] {
    return Array.from(this.availabilityMap.values());
  }

  async installAgentCli(agentId: string): Promise<{ ok: boolean; output: string }> {
    const agent = this.store.listAgents().find((a) => a.id === agentId);
    if (!agent) return { ok: false, output: `Agent not found: ${agentId}` };
    const result = await installCliForAgent(agent);
    await this.refreshAvailability(true);
    return result;
  }

  // --- Projects ---
  listProjects(): ProjectInfo[] {
    return this.store.listProjects();
  }

  openProject(workspacePath: string, name?: string): ProjectInfo {
    const project = this.store.createOrGetProject(workspacePath, name);
    void this.mcpHost.syncAndConnect(project.path);
    return project;
  }

  deleteProject(projectId: string): void {
    this.store.deleteProject(projectId);
  }

  // --- Sessions ---
  listSessions(projectId?: string): SessionInfo[] {
    return this.store.listSessions(projectId);
  }

  createSession(title: string, workspacePath: string, projectId?: string): SessionInfo {
    return this.store.createSession(title, workspacePath, projectId);
  }

  getSession(sessionId: string): SessionInfo | null {
    return this.store.getSession(sessionId);
  }

  updateSessionWorkspace(sessionId: string, workspacePath: string): void {
    this.store.updateSessionWorkspace(sessionId, workspacePath);
    void this.mcpHost.syncAndConnect(workspacePath);
  }

  // --- Agents ---
  listAgents(): AgentConfig[] {
    return this.store.listAgents();
  }

  async upsertAgent(agent: AgentConfig): Promise<{ agent: AgentConfig; availability: AgentAvailability }> {
    const availability = await checkAgentAvailability(agent, this.mcpHost.listStatuses());
    this.availabilityMap.set(agent.id, availability);
    // Enforce: unavailable agents cannot be ticked/enabled
    const sanitized: AgentConfig = {
      ...agent,
      enabled: availability.available ? agent.enabled : false,
    };
    this.store.upsertAgent(sanitized);
    this.broadcast({ type: "availability_updated", availability: this.listAvailability() });
    return { agent: sanitized, availability };
  }

  deleteAgent(agentId: string): void {
    this.store.deleteAgent(agentId);
    this.availabilityMap.delete(agentId);
  }

  getAgentStates(sessionId?: string): AgentRuntimeState[] {
    const agents = this.store.listAgents();
    return agents.map((a) => {
      const existing = this.runtimeStates.get(a.id);
      const cursor = sessionId ? this.store.getAgentCursor(sessionId, a.id).lastSeenSeqId : 0;
      return {
        agentId: a.id,
        status: existing?.status ?? "idle",
        currentTask: existing?.currentTask,
        activeScopes: existing?.activeScopes,
        lastError: existing?.lastError,
        lastSeenSeqId: cursor,
      };
    });
  }

  private setAgentState(sessionId: string, agentId: string, patch: Partial<AgentRuntimeState>): void {
    const cursor = this.store.getAgentCursor(sessionId, agentId).lastSeenSeqId;
    const prev = this.runtimeStates.get(agentId) ?? {
      agentId,
      status: "idle" as const,
      lastSeenSeqId: cursor,
    };
    const next: AgentRuntimeState = { ...prev, ...patch, lastSeenSeqId: cursor };
    this.runtimeStates.set(agentId, next);
    this.broadcast({ type: "agent_state", state: next });
  }

  // --- Events, Compaction & Context ---
  listEvents(sessionId: string): CanonicalEvent[] {
    return this.store.listEvents(sessionId);
  }

  promoteEventVisibility(seqId: number, visibility: EventVisibility): CanonicalEvent | null {
    const updated = this.store.setEventVisibility(seqId, visibility);
    if (updated) this.broadcast({ type: "event_updated", event: updated });
    return updated;
  }

  compactSession(sessionId: string): CanonicalEvent {
    const events = this.store.listEvents(sessionId);
    const { summary, compactedUpToSeqId } = buildCompactionSummary(events);
    const ev = this.store.appendEvent({
      sessionId,
      actorId: "system",
      actorName: "HiveMind Compactor",
      type: "checkpoint_summary",
      content: summary,
      visibility: "shared",
      metadata: { compactedUpToSeqId },
    });
    this.broadcast({ type: "event_created", event: ev });
    return ev;
  }

  importExternalReply(req: ImportExternalReplyRequest): CanonicalEvent {
    const event = this.store.appendEvent({
      sessionId: req.sessionId,
      actorId: req.actorId || "gemini-web",
      actorName: req.actorName || "Gemini Web",
      type: "agent_message",
      content: req.content,
      visibility: req.visibility,
    });
    this.broadcast({ type: "event_created", event });
    return event;
  }

  buildGeminiBrief(sessionId: string, question?: string): string {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return buildGeminiContextBrief({
      sessionTitle: session.title,
      workspacePath: session.workspacePath,
      events: this.store.listEvents(sessionId),
      question,
    });
  }

  previewCompiledContext(sessionId: string, agentId: string): unknown {
    const session = this.store.getSession(sessionId);
    const agent = this.store.listAgents().find((a) => a.id === agentId);
    if (!session || !agent) throw new Error("Session or Agent not found");
    const events = this.store.listEvents(sessionId);
    const skills = discoverSkills(session.workspacePath);

    if (agent.driver === "api") {
      return {
        mode: "api",
        compiled: compileForApiAgent({ agent, events, workspacePath: session.workspacePath, skills }),
      };
    }
    const cursor = this.store.getAgentCursor(sessionId, agent.id);
    const latestSeqId = this.store.getLatestSeqId(sessionId);
    return {
      mode: "cli",
      lastSeenSeqId: cursor.lastSeenSeqId,
      latestSeqId,
      delta: compileDeltaForCliAgent({
        agent,
        events,
        lastSeenSeqId: cursor.lastSeenSeqId,
        snapshotSeqId: latestSeqId,
        taskPrompt: "<next user task>",
      }),
    };
  }

  // --- Skills, MCP, Approvals, Usage, Locks, Worktrees ---
  listSkills(sessionId?: string): SkillSummary[] {
    const session = sessionId ? this.store.getSession(sessionId) : null;
    return discoverSkills(session?.workspacePath);
  }

  getUsageSummaries(sessionId?: string): AgentUsageSummary[] {
    return this.usageTracker.getSummaries(this.store.listAgents(), this.availabilityMap, sessionId);
  }

  listLocks(): FileLockInfo[] {
    return this.lockManager.listLocks();
  }

  listMcpServers(): McpServerStatus[] {
    return this.mcpHost.listStatuses();
  }

  async syncMcpServers(sessionId?: string): Promise<McpServerStatus[]> {
    const session = sessionId ? this.store.getSession(sessionId) : null;
    return this.mcpHost.syncAndConnect(session?.workspacePath);
  }

  async addMcpServer(cfg: McpServerConfig): Promise<McpServerStatus[]> {
    return this.mcpHost.addServerConfig(cfg);
  }

  removeMcpServer(name: string): McpServerStatus[] {
    return this.mcpHost.removeServerConfig(name);
  }

  getApprovalPolicy(): ApprovalPolicy {
    return this.approvalGate.getPolicy();
  }

  setApprovalPolicy(policy: ApprovalPolicy): void {
    this.approvalGate.setPolicy(policy);
  }

  listPendingApprovals(): ApprovalRequest[] {
    return this.approvalGate.listPending();
  }

  resolveApproval(id: string, approved: boolean): ApprovalRequest | null {
    return this.approvalGate.resolve(id, approved);
  }

  async listSessionWorktrees(sessionId: string): Promise<WorktreeInfo[]> {
    const session = this.store.getSession(sessionId);
    if (!session) return [];
    return listWorktrees(session.workspacePath);
  }

  async createSessionWorktree(sessionId: string, name: string): Promise<WorktreeInfo> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return createWorktree(session.workspacePath, name);
  }

  async diffWorktree(worktreePath: string): Promise<string> {
    return getWorktreeDiff(worktreePath);
  }

  async mergeSessionWorktree(
    sessionId: string,
    worktreePath: string,
    branch: string
  ): Promise<{ output: string }> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return mergeWorktree(session.workspacePath, worktreePath, branch);
  }

  async removeSessionWorktree(
    sessionId: string,
    worktreePath: string,
    branch?: string
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    await removeWorktree(session.workspacePath, worktreePath, branch);
  }

  // --- Mention Routing & Parallel Execution ---
  private resolveTargets(
    content: string,
    explicitTargetIds?: string[],
    explicitScopes?: Record<string, string[]>
  ): Array<{ agent: AgentConfig; scopes?: string[] }> {
    const readyAgents = this.store
      .listAgents()
      .filter((a) => a.enabled && (this.availabilityMap.get(a.id)?.available ?? false));

    if (explicitTargetIds && explicitTargetIds.length > 0) {
      return explicitTargetIds
        .map((id) => readyAgents.find((a) => a.id === id))
        .filter((a): a is AgentConfig => Boolean(a))
        .map((agent) => ({ agent, scopes: explicitScopes?.[agent.id] }));
    }

    if (/@all\b/i.test(content)) {
      return readyAgents.map((agent) => ({ agent, scopes: explicitScopes?.[agent.id] }));
    }

    const matched = new Map<string, { agent: AgentConfig; scopes?: string[] }>();
    const regex = /@([a-zA-Z0-9_-]+)(?:\s*\[([^\]]+)\])?/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(content)) !== null) {
      const handle = m[1].toLowerCase();
      const scopeRaw = m[2];
      const agent = readyAgents.find(
        (a) => a.handle.toLowerCase() === handle || a.id.toLowerCase() === handle
      );
      if (agent) {
        const parsedScopes = scopeRaw
          ? scopeRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : explicitScopes?.[agent.id];
        matched.set(agent.id, { agent, scopes: parsedScopes });
      }
    }

    if (matched.size > 0) return Array.from(matched.values());
    return readyAgents.length > 0 ? [{ agent: readyAgents[0] }] : [];
  }

  async sendMessage(req: SendMessageRequest): Promise<{
    userEvent: CanonicalEvent;
    dispatchedAgents: string[];
  }> {
    const session = this.store.getSession(req.sessionId);
    if (!session) throw new Error(`Session not found: ${req.sessionId}`);

    const targets = this.resolveTargets(req.content, req.targetAgentIds, req.scopesByAgent);
    const visibility: EventVisibility = req.visibility ?? "shared";

    const userEvent = this.store.appendEvent({
      sessionId: req.sessionId,
      actorId: "user",
      actorName: "You",
      type: "user_message",
      content: req.content,
      visibility,
      targetAgentId: visibility === "private" && targets.length === 1 ? targets[0].agent.id : undefined,
    });
    this.broadcast({ type: "event_created", event: userEvent });

    const snapshotSeqId = userEvent.seqId;
    const useWorktrees = Boolean(req.useWorktrees) && targets.length > 1;
    const transport: DispatchTransport = req.transport ?? "auto";

    void Promise.allSettled(
      targets.map(({ agent, scopes }) =>
        this.runSingleAgent({
          session,
          agent,
          snapshotSeqId,
          taskPrompt: req.content,
          visibility,
          scopes,
          useWorktree: useWorktrees,
          transport,
        })
      )
    );

    return {
      userEvent,
      dispatchedAgents: targets.map((t) => t.agent.id),
    };
  }

  private async runSingleAgent(params: {
    session: SessionInfo;
    agent: AgentConfig;
    snapshotSeqId: number;
    taskPrompt: string;
    visibility: EventVisibility;
    scopes?: string[];
    useWorktree?: boolean;
    transport?: DispatchTransport;
  }): Promise<void> {
    const { session, agent, snapshotSeqId, taskPrompt, visibility, scopes, useWorktree, transport } = params;
    const runId = crypto.randomUUID();
    const acquiredLockIds: string[] = [];

    let executionPath = session.workspacePath;
    let worktreeBranch: string | undefined;

    if (useWorktree) {
      try {
        const wt = await createWorktree(session.workspacePath, agent.handle);
        executionPath = wt.path;
        worktreeBranch = wt.branch;
      } catch {
        // Fallback to main workspace if not a git repo
      }
    } else if (scopes && scopes.length > 0) {
      for (const pattern of scopes) {
        const res = this.lockManager.acquire({
          agentId: agent.id,
          agentName: agent.name,
          pattern,
          mode: "write",
        });
        if (!res.ok) {
          const errMsg = `Scope conflict on "${pattern}" — already locked by ${res.conflictWith.agentName} (${res.conflictWith.pattern}).`;
          this.broadcast({
            type: "agent_stream_done",
            sessionId: session.id,
            agentId: agent.id,
            runId,
            error: errMsg,
          });
          return;
        }
        acquiredLockIds.push(res.lockId);
      }
    }

    this.setAgentState(session.id, agent.id, {
      status: "working",
      currentTask: taskPrompt.slice(0, 120),
      activeScopes: worktreeBranch ? [`worktree:${worktreeBranch}`] : scopes,
      lastError: undefined,
    });

    try {
      const events = this.store.listEvents(session.id);
      const skills = discoverSkills(executionPath);
      const callbacks = {
        onChunk: (chunk: string, kind: "text" | "thinking" | "tool" | "stderr") => {
          this.broadcast({
            type: "agent_stream_chunk",
            sessionId: session.id,
            agentId: agent.id,
            agentName: agent.name,
            runId,
            chunk,
            kind,
          });
        },
        onToolEvent: (info: {
          toolName: string;
          args: Record<string, unknown>;
          output: string;
          filesChanged?: string[];
        }) => {
          const ev = this.store.appendEvent({
            sessionId: session.id,
            actorId: agent.id,
            actorName: agent.name,
            type: "tool_result",
            content: info.output.slice(0, 800),
            visibility,
            targetAgentId: visibility === "private" ? agent.id : undefined,
            metadata: {
              toolName: info.toolName,
              toolArgs: info.args,
              filesChanged: info.filesChanged,
              worktreeBranch,
            },
          });
          this.broadcast({ type: "event_created", event: ev });
        },
      };

      const effectiveDriver =
        transport === "mcp"
          ? "mcp"
          : transport === "cli" && agent.driver !== "api"
          ? "cli"
          : agent.driver;

      const result =
        effectiveDriver === "api"
          ? await runApiAgent({
              sessionId: session.id,
              agent,
              compiled: compileForApiAgent({
                agent,
                events,
                workspacePath: executionPath,
                skills,
                snapshotSeqId,
                scopes: worktreeBranch ? undefined : scopes,
              }),
              workspacePath: executionPath,
              skills,
              lockManager: this.lockManager,
              mcpHost: this.mcpHost,
              approvalGate: this.approvalGate,
              scopes: worktreeBranch ? undefined : scopes,
              callbacks,
            })
          : effectiveDriver === "mcp"
          ? await (() => {
              const cursor = this.store.getAgentCursor(session.id, agent.id);
              const delta = compileDeltaForCliAgent({
                agent,
                events,
                lastSeenSeqId: cursor.lastSeenSeqId,
                snapshotSeqId,
                taskPrompt,
                scopes: worktreeBranch ? undefined : scopes,
              });
              return runMcpAgent({
                agent,
                delta,
                workspacePath: executionPath,
                mcpHost: this.mcpHost,
                callbacks,
              });
            })()
          : await (() => {
              const cursor = this.store.getAgentCursor(session.id, agent.id);
              const delta = compileDeltaForCliAgent({
                agent,
                events,
                lastSeenSeqId: cursor.lastSeenSeqId,
                snapshotSeqId,
                taskPrompt,
                scopes: worktreeBranch ? undefined : scopes,
              });
              return runCliAgent({
                agent,
                delta,
                workspacePath: executionPath,
                cliSessionId: cursor.cliSessionId,
                callbacks,
              });
            })();

      if (result.usage) {
        this.usageTracker.record(session.id, agent, result.usage);
        this.broadcast({
          type: "usage_updated",
          summaries: this.getUsageSummaries(session.id),
        });
      }

      const agentEvent = this.store.appendEvent({
        sessionId: session.id,
        actorId: agent.id,
        actorName: agent.name,
        type: "agent_message",
        content: result.text,
        visibility,
        targetAgentId: visibility === "private" ? agent.id : undefined,
        metadata: {
          filesChanged: result.filesChanged,
          scopeGlobs: scopes,
          worktreeBranch,
          usage: result.usage,
        },
      });

      this.store.updateAgentCursor(session.id, agent.id, agentEvent.seqId, result.cliSessionId);
      this.broadcast({ type: "event_created", event: agentEvent });
      this.broadcast({
        type: "agent_stream_done",
        sessionId: session.id,
        agentId: agent.id,
        runId,
        event: agentEvent,
      });

      this.setAgentState(session.id, agent.id, {
        status: "idle",
        currentTask: undefined,
        activeScopes: undefined,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setAgentState(session.id, agent.id, {
        status: "error",
        currentTask: undefined,
        activeScopes: undefined,
        lastError: msg,
      });
      this.broadcast({
        type: "agent_stream_done",
        sessionId: session.id,
        agentId: agent.id,
        runId,
        error: msg,
      });
    } finally {
      for (const id of acquiredLockIds) {
        this.lockManager.release(id);
      }
    }
  }
}
