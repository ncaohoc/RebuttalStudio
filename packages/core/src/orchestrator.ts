import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentAvailability,
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  ApprovalPolicy,
  GitPermission,
  GitStatus,
  PullRequestList,
  ApprovalRequest,
  CanonicalEvent,
  DebateTurn,
  DispatchTransport,
  EventVisibility,
  FileLockInfo,
  ImportExternalReplyRequest,
  Lineup,
  McpServerConfig,
  McpServerStatus,
  ModelOption,
  ProjectAgentRole,
  ProjectInfo,
  QuotaWindow,
  RoomContextInfo,
  RoomMember,
  SendMessageRequest,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
  WorktreeInfo,
} from "@rebuttal/shared";
import { roomContextTokens, sinceLastSummary } from "@rebuttal/shared";
import { ApprovalGate } from "./capabilities/approvalGate.js";
import { formatAttachmentsForPrompt } from "./capabilities/attachments.js";
import { collectOutputFiles } from "./capabilities/outputFiles.js";
import { SharedMcpHost } from "./capabilities/mcpHost.js";
import { discoverSkills } from "./capabilities/skillsLoader.js";
import {
  buildFallbackSummary,
  buildSummaryPrompt,
  buildGeminiContextBrief,
  buildManagerDelegationAppendix,
  compileDeltaForCliAgent,
  compileForApiAgent,
  filterVisibleEvents,
  parseDelegationTasks,
} from "./compiler/contextCompiler.js";
import { buildDebatePrompt, isWorthRetrying, MAX_DEBATE_ROUNDS, summarizeFailure } from "./debate.js";
import {
  checkAgentAvailability,
  checkAllAgentsAvailability,
  installCliForAgent,
} from "./drivers/agentDoctor.js";
import { runApiAgent } from "./drivers/apiDriver.js";
import { enforcesReadOnly, runCliAgent } from "./drivers/cliDriver.js";
import { describeGitPermission, effectiveGitPermission } from "./drivers/gitPermissions.js";
import { listModels } from "./drivers/modelCatalog.js";
import { buildTeamNote, normalizeMembers, toMemberConfig, withAvatars } from "./room.js";
import { ASK_USER_INSTRUCTIONS, extractQuestions } from "./questions.js";
import { getGitStatus, listPullRequests, syncWithRemote } from "./workspace/gitStatus.js";
import { runMcpAgent } from "./drivers/mcpDriver.js";
import type { DriverResult } from "./drivers/types.js";
import { EventStore } from "./store/eventStore.js";
import { fetchAgyQuota } from "./usage/agyQuotaFetcher.js";
import { fetchClaudeQuota } from "./usage/claudeQuotaFetcher.js";
import { contextWindowKey, contextWindowOf, maxContextLimit } from "./usage/contextWindow.js";
import { UsageTracker } from "./usage/usageTracker.js";
import { studioDataDir } from "./workspace/appDirs.js";
import { listChangedSince, takeWorkspaceSnapshot } from "./workspace/changeDetector.js";
import { isInScope, LockManager } from "./workspace/lockManager.js";
import { isPathInside } from "./workspace/pathGuard.js";
import {
  canUseWorktrees,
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

/** The members of a session that can run now. */
interface Room {
  members: AgentConfig[];
  custom: boolean; // The user set up the roles, models and effort
}

export class StudioOrchestrator extends EventEmitter {
  public readonly store: EventStore;
  public readonly usageTracker: UsageTracker;
  public readonly lockManager: LockManager;
  public readonly mcpHost: SharedMcpHost;
  public readonly approvalGate: ApprovalGate;
  private gitPermission: GitPermission = "view";
  private runtimeStates = new Map<string, AgentRuntimeState>();
  private availabilityMap = new Map<string, AgentAvailability>();
  private activeRuns = new Map<string, AbortController>();
  private quotaLookup: Promise<boolean> | null = null;
  private quotaLookupDue = false; // Asked for during a run
  private agyLookup: Promise<unknown> | null = null;
  private turnsInProgress = new Map<string, number>(); // By session
  private compactions = new Map<string, Promise<CanonicalEvent>>(); // By session
  /** Folder of the project that a new user starts with. */
  public defaultProjectDir = path.join(os.homedir(), "Documents", "RebuttalStudio");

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
    this.refreshLiveQuotasInBackground();
  }

  /** The provider lookup can take up to 15s, so callers never wait; clients get `usage_updated`. */
  refreshLiveQuotasInBackground(sessionId?: string, forceRefresh = false): void {
    this.refreshLiveQuotas(forceRefresh)
      .then((changed) => {
        if (changed) this.broadcast({ type: "usage_updated", summaries: this.getUsageSummaries(sessionId) });
      })
      .catch((err) => console.error("[RebuttalStudio] Quota refresh failed:", err));
  }

  /** The lookup starts agy, which can break an agy run starting at the same moment, so it waits until no agent runs. */
  async refreshLiveQuotas(forceRefresh = false): Promise<boolean> {
    if (this.activeRuns.size > 0) {
      this.quotaLookupDue = true;
      return false;
    }
    if (this.quotaLookup) return this.quotaLookup;
    const lookup = this.lookUpQuotas(forceRefresh).finally(() => (this.quotaLookup = null));
    this.quotaLookup = lookup;
    return lookup;
  }

  private endRun(id: string, sessionId: string, aborted: boolean): void {
    this.activeRuns.delete(id);
    if (aborted || !this.quotaLookupDue || this.activeRuns.size > 0) return;
    this.quotaLookupDue = false;
    this.refreshLiveQuotasInBackground(sessionId, true);
  }

  private async lookUpQuotas(forceRefresh: boolean): Promise<boolean> {
    let changed = false;
    const agents = this.store.listAgents();
    await Promise.all(
      agents.map(async (agent) => {
        if (!(this.availabilityMap.get(agent.id)?.available ?? false)) return;
        if (agent.driver !== "cli") return;
        let windows: QuotaWindow[] | null = null;
        if (agent.cliPreset === "agy") {
          const lookup = fetchAgyQuota(agent, forceRefresh);
          this.agyLookup = lookup;
          windows = await lookup;
        } else if (agent.cliPreset === "claude") {
          windows = await fetchClaudeQuota(agent, forceRefresh);
        }
        if (windows?.length) {
          this.usageTracker.saveProviderQuota(agent.id, windows);
          changed = true;
        }
      })
    );
    return changed;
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
      } else if (autoEnableDetected && r.available && !agent.enabled && !agent.userDisabled && agent.driver === "cli") {
        // Auto-enable detected installed CLIs on startup, unless the user turned them off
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

  /** Opens the default project, creating its folder. */
  openDefaultProject(): ProjectInfo {
    return this.store.createOrGetProject(this.ensureDefaultProjectDir(), "Default Project");
  }

  private ensureDefaultProjectDir(): string {
    try {
      fs.mkdirSync(this.defaultProjectDir, { recursive: true });
    } catch {
      // Windows can keep apps out of Documents
      this.defaultProjectDir = path.join(studioDataDir(), "default-project");
      fs.mkdirSync(this.defaultProjectDir, { recursive: true });
    }
    return this.defaultProjectDir;
  }

  /** Up to 0.4.1 the default project was the app's own folder, which an update replaces. */
  moveProjectOutOf(installDir: string): void {
    const same = (a: string, b: string) => path.relative(path.resolve(a), path.resolve(b)) === "";
    const project = this.store.listProjects().find((p) => same(p.path, installDir));
    if (project) this.store.moveProject(project.id, this.ensureDefaultProjectDir());
  }

  openProject(workspacePath: string, name?: string): ProjectInfo {
    // Fix P0 #7: Do NOT auto-spawn untrusted workspace .rebuttal/mcp.json on open.
    // Users explicitly click "Sync" in the MCP tab when they trust the workspace.
    if (name !== "__chat_chit__" && !fs.statSync(path.resolve(workspacePath), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Folder not found: ${workspacePath}`);
    }
    return this.store.createOrGetProject(workspacePath, name);
  }

  deleteProject(projectId: string): void {
    this.store.deleteProject(projectId);
  }

  setProjectManager(projectId: string, agentId: string | null): ProjectInfo | null {
    if (agentId && !(this.availabilityMap.get(agentId)?.available ?? false)) {
      throw new Error(`Agent "${agentId}" is not available to be Manager.`);
    }
    if (agentId) {
      const a = this.store.listAgents().find((x) => x.id === agentId);
      if (a && !a.enabled) this.store.upsertAgent({ ...a, enabled: true, userDisabled: false });
    }
    return this.store.setProjectManager(projectId, agentId);
  }

  listProjectRoles(projectId: string): ProjectAgentRole[] {
    return this.store.listProjectRoles(projectId);
  }

  upsertProjectRole(role: Omit<ProjectAgentRole, "updatedAt">): ProjectAgentRole {
    return this.store.upsertProjectRole(role);
  }

  /** Forgets the saved role, so the Manager may suggest one again. */
  deleteProjectRole(projectId: string, agentId: string): void {
    this.store.deleteProjectRole(projectId, agentId);
  }

  // --- Lineups ---
  private isReady(agent: AgentConfig): boolean {
    return agent.enabled && (this.availabilityMap.get(agent.id)?.available ?? false);
  }

  /** Until someone edits the lineup: one member per ready agent, with its saved project role. */
  private defaultMembers(projectId?: string): RoomMember[] {
    const managerId = projectId ? this.store.getProject(projectId)?.managerAgentId : undefined;
    const roles = projectId ? this.store.listProjectRoles(projectId) : [];
    return this.store
      .listAgents()
      .filter((a) => this.isReady(a))
      .map((a) => {
        const saved = roles.find((r) => r.agentId === a.id);
        return {
          id: a.id, // Keeps earlier messages and resumed CLI conversations with this member
          agentId: a.id,
          name: a.name,
          handle: a.handle,
          color: a.color,
          model: saved?.model || a.model,
          effort: saved?.effort || a.effort,
          role: saved?.roleFlag || a.roleFlag,
          scopes: saved?.scopes,
          isLead: managerId ? a.id === managerId : Boolean(a.isManager),
        };
      });
  }

  getProjectLineup(projectId: string): Lineup {
    const saved = this.store.getLineup("projects", projectId);
    return { members: withAvatars(saved ?? this.defaultMembers(projectId)), custom: saved !== null };
  }

  /** Applies to rooms created from now on; existing rooms keep the members they have. */
  setProjectLineup(projectId: string, members: unknown): Lineup {
    if (!this.store.getProject(projectId)) throw new Error("Project not found");
    const normalized = normalizeMembers(members, this.store.listAgents());
    const before = this.getProjectLineup(projectId);
    for (const session of this.store.listSessions(projectId)) {
      if (before.members.length > 0 && !this.store.getLineup("sessions", session.id)) {
        this.store.setLineup("sessions", session.id, before.members);
      }
    }
    this.store.setLineup("projects", projectId, normalized);
    return { members: normalized, custom: true };
  }

  getSessionLineup(sessionId: string): Lineup {
    const saved = this.store.getLineup("sessions", sessionId);
    if (saved) return { members: withAvatars(saved), custom: true };
    const projectId = this.store.getSession(sessionId)?.projectId;
    return projectId ? this.getProjectLineup(projectId) : { members: withAvatars(this.defaultMembers()), custom: false };
  }

  setSessionLineup(sessionId: string, members: unknown): Lineup {
    if (!this.store.getSession(sessionId)) throw new Error("Session not found");
    const normalized = normalizeMembers(members, this.store.listAgents());
    this.store.setLineup("sessions", sessionId, normalized);
    return { members: normalized, custom: true };
  }

  private getRoom(sessionId: string): Room {
    const { members, custom } = this.getSessionLineup(sessionId);
    const agents = this.store.listAgents();
    return {
      custom,
      members: members.flatMap((m) => {
        const base = agents.find((a) => a.id === m.agentId);
        return base && this.isReady(base) ? [toMemberConfig(base, m)] : [];
      }),
    };
  }

  async listAgentModels(agentId: string): Promise<ModelOption[]> {
    const agent = this.store.listAgents().find((a) => a.id === agentId);
    return agent ? listModels(agent) : [];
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

  /** Mask raw apiKey before sending to UI / HTTP clients (Fix P0 #1) */
  listPublicAgents(): AgentConfig[] {
    return this.store.listAgents().map((a) => ({
      ...a,
      hasApiKey: Boolean(a.apiKey?.trim()),
      apiKey: undefined,
    }));
  }

  async upsertAgent(agent: AgentConfig): Promise<{ agent: AgentConfig; availability: AgentAvailability }> {
    const existing = this.store.listAgents().find((a) => a.id === agent.id);
    // Preserve stored apiKey if UI omitted it (masked)
    const merged: AgentConfig = {
      ...agent,
      apiKey: agent.apiKey !== undefined ? agent.apiKey : existing?.apiKey,
      hasApiKey: undefined,
      // Only an explicit on -> off switch (or creating it off) counts as the user's choice;
      // an agent that is off because its CLI is missing must still auto-enable later.
      userDisabled: agent.enabled ? false : existing && !existing.enabled ? existing.userDisabled : true,
    };
    const availability = await checkAgentAvailability(merged, this.mcpHost.listStatuses());
    this.availabilityMap.set(merged.id, availability);
    const sanitized: AgentConfig = {
      ...merged,
      enabled: availability.available ? merged.enabled : false,
      isManager: availability.available ? Boolean(merged.isManager) : false,
    };
    if (sanitized.isManager) {
      // Ensure only 1 agent holds the Manager flag at a time
      for (const other of this.store.listAgents()) {
        if (other.id !== sanitized.id && other.isManager) {
          this.store.upsertAgent({ ...other, isManager: false });
        }
      }
    }
    this.store.upsertAgent(sanitized);
    this.broadcast({ type: "availability_updated", availability: this.listAvailability() });
    return {
      agent: { ...sanitized, hasApiKey: Boolean(sanitized.apiKey?.trim()), apiKey: undefined },
      availability,
    };
  }

  stopAllRuns(): number {
    let count = 0;
    for (const [runId, ctrl] of this.activeRuns.entries()) {
      ctrl.abort();
      this.activeRuns.delete(runId);
      count++;
    }
    return count;
  }

  deleteAgent(agentId: string): void {
    this.store.deleteAgent(agentId);
    this.availabilityMap.delete(agentId);
  }

  getAgentStates(sessionId?: string): AgentRuntimeState[] {
    // Room members run under their own ids, next to the installed agents
    const ids = new Set([...this.store.listAgents().map((a) => a.id), ...this.runtimeStates.keys()]);
    return Array.from(ids, (agentId) => {
      const existing = this.runtimeStates.get(agentId);
      const cursor = sessionId ? this.store.getAgentCursor(sessionId, agentId).lastSeenSeqId : 0;
      return {
        agentId,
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

  /** Replaces what agents read of a room by a summary. Messages stay in the chat; new ones wait until it is written. */
  compactSession(sessionId: string): Promise<CanonicalEvent> {
    const running = this.compactions.get(sessionId);
    if (running) return running;
    const work = this.summarizeSession(sessionId).finally(() => this.compactions.delete(sessionId));
    this.compactions.set(sessionId, work);
    return work;
  }

  private async summarizeSession(sessionId: string): Promise<CanonicalEvent> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (this.turnsInProgress.get(sessionId)) throw new Error("Wait until the agents in this room have finished.");
    const events = sinceLastSummary(this.store.listEvents(sessionId).filter((e) => e.visibility === "shared"));
    if (!events.some((e) => e.type !== "checkpoint_summary")) throw new Error("There is nothing new to summarize.");
    const compactedUpToSeqId = Math.max(...events.map((e) => e.seqId));

    const writers = this.getRoom(sessionId)
      .members.filter((a) => this.resolveDriver(a) !== "mcp")
      .sort((a, b) => Number(Boolean(b.isManager)) - Number(Boolean(a.isManager)))
      .slice(0, 2);
    let content: string | undefined;
    for (const agent of writers) {
      content = await this.writeSummary(session, agent, buildSummaryPrompt(events));
      if (content) break;
    }
    const ev = this.store.appendEvent({
      sessionId,
      actorId: "system",
      actorName: "RebuttalStudio",
      type: "checkpoint_summary",
      content: content ?? buildFallbackSummary(events),
      visibility: "shared",
      metadata: { compactedUpToSeqId },
    });
    // A resumed CLI conversation would still hold everything that was just summarized
    this.store.clearAgentCursors(sessionId);
    this.broadcast({ type: "event_created", event: ev });
    return ev;
  }

  /** Undefined when the agent could not answer; throws when the user stopped it. */
  private async writeSummary(session: SessionInfo, agent: AgentConfig, prompt: string): Promise<string | undefined> {
    const runId = crypto.randomUUID();
    const abortCtrl = new AbortController();
    this.activeRuns.set(runId, abortCtrl);
    const run = { sessionId: session.id, agentId: agent.id, agentName: agent.name, runId };
    this.broadcast({ type: "agent_stream_chunk", ...run, chunk: "Summarizing the conversation", kind: "tool" });
    const common = {
      agent,
      workspacePath: session.workspacePath,
      readOnly: true,
      signal: abortCtrl.signal,
      callbacks: { onChunk: () => {} },
    };
    try {
      if (agent.driver === "cli" && agent.cliPreset === "agy") await this.agyLookup?.catch(() => null);
      const result =
        agent.driver === "api"
          ? await runApiAgent({
              ...common,
              sessionId: session.id,
              compiled: {
                systemPrompt: "You summarize conversations accurately and completely.",
                messages: [{ role: "user", content: prompt }],
                includedSeqIds: [],
              },
              skills: [],
              lockManager: this.lockManager,
            })
          : await runCliAgent({ ...common, delta: { promptText: prompt, fromSeqId: 0, toSeqId: 0, deltaCount: 0 } });
      if (result.usage) {
        this.usageTracker.record(session.id, { ...agent, id: agent.baseAgentId ?? agent.id }, result.usage);
      }
      return result.text.trim() || undefined;
    } catch (err) {
      if (abortCtrl.signal.aborted) throw err;
      console.error(`[RebuttalStudio] @${agent.handle} could not summarize:`, err);
      return undefined;
    } finally {
      this.broadcast({ type: "agent_stream_done", ...run });
      this.endRun(runId, session.id, abortCtrl.signal.aborted);
    }
  }

  /** Undefined for a room without agents. */
  getRoomContext(sessionId: string): RoomContextInfo | undefined {
    const [smallest] = this.getRoom(sessionId)
      .members.map((a) => ({
        handle: a.handle,
        window: contextWindowOf(a, this.store.getContextWindow(contextWindowKey(a))),
      }))
      .sort((a, b) => a.window - b.window);
    return smallest && { ...smallest, maxLimit: maxContextLimit(smallest.window) };
  }

  private endTurn(sessionId: string, contextLimit: number): void {
    const left = (this.turnsInProgress.get(sessionId) ?? 1) - 1;
    if (left > 0) {
      this.turnsInProgress.set(sessionId, left);
      return;
    }
    this.turnsInProgress.delete(sessionId);
    if (contextLimit <= 0) return;
    const limit = Math.min(contextLimit, this.getRoomContext(sessionId)?.maxLimit ?? contextLimit);
    if (roomContextTokens(this.store.listEvents(sessionId)) >= limit) {
      this.compactSession(sessionId).catch((err) => console.error("[RebuttalStudio] Not summarized:", err));
    }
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
    const agent =
      this.getRoom(sessionId).members.find((a) => a.id === agentId) ??
      this.store.listAgents().find((a) => a.id === agentId);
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
    const statuses = await this.mcpHost.syncAndConnect(session?.workspacePath);
    await this.refreshAvailability(false);
    return statuses;
  }

  async addMcpServer(cfg: McpServerConfig): Promise<McpServerStatus[]> {
    const statuses = await this.mcpHost.addServerConfig(cfg);
    await this.refreshAvailability(false);
    return statuses;
  }

  removeMcpServer(name: string): McpServerStatus[] {
    const statuses = this.mcpHost.removeServerConfig(name);
    void this.refreshAvailability(false);
    return statuses;
  }

  getApprovalPolicy(): ApprovalPolicy {
    return this.approvalGate.getPolicy();
  }

  setApprovalPolicy(policy: ApprovalPolicy): void {
    this.approvalGate.setPolicy(policy);
  }

  getGitPermission(): GitPermission {
    return this.gitPermission;
  }

  setGitPermission(level: GitPermission): void {
    this.gitPermission = level;
  }

  listPendingApprovals(): ApprovalRequest[] {
    return this.approvalGate.listPending();
  }

  resolveApproval(id: string, approved: boolean): ApprovalRequest | null {
    return this.approvalGate.resolve(id, approved);
  }

  async getSessionGitStatus(sessionId: string): Promise<GitStatus | null> {
    const session = this.store.getSession(sessionId);
    return session ? getGitStatus(session.workspacePath) : null;
  }

  async syncSessionGit(sessionId: string, action: "fetch" | "pull"): Promise<{ ok: boolean; output: string }> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return syncWithRemote(session.workspacePath, action);
  }

  async listSessionPullRequests(sessionId: string): Promise<PullRequestList> {
    const session = this.store.getSession(sessionId);
    if (!session) return { pullRequests: [] };
    return listPullRequests(session.workspacePath);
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
    readyAgents: AgentConfig[],
    content: string,
    explicitTargetIds?: string[],
    explicitScopes?: Record<string, string[]>
  ): Array<{ agent: AgentConfig; scopes?: string[] }> {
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

    // Nobody named: the lead answers first and delegates
    const agent = readyAgents.find((a) => a.isManager) ?? readyAgents[0];
    return agent ? [{ agent }] : [];
  }

  async sendMessage(req: SendMessageRequest): Promise<{
    userEvent: CanonicalEvent;
    dispatchedAgents: string[];
  }> {
    while (this.compactions.has(req.sessionId)) await this.compactions.get(req.sessionId)?.catch(() => null);
    this.turnsInProgress.set(req.sessionId, (this.turnsInProgress.get(req.sessionId) ?? 0) + 1);
    let work: Promise<unknown> | undefined;
    try {
      const { runs, ...sent } = await this.dispatch(req);
      work = runs;
      return sent;
    } finally {
      const limit = Number(req.contextLimit) || 0;
      if (work) void work.finally(() => this.endTurn(req.sessionId, limit));
      else this.endTurn(req.sessionId, 0);
    }
  }

  /** `runs` settles when all agents have finished and never rejects. */
  private async dispatch(req: SendMessageRequest): Promise<{
    userEvent: CanonicalEvent;
    dispatchedAgents: string[];
    runs: Promise<unknown>;
  }> {
    const session = this.store.getSession(req.sessionId);
    if (!session) throw new Error(`Session not found: ${req.sessionId}`);

    const room = this.getRoom(session.id);
    const readyAgents = room.members;

    // Only treat @mention as explicit if it matches @all or an actual enabled agent (not emails or @types/node)
    const mentionedHandles = Array.from(req.content.matchAll(/@([a-zA-Z0-9_-]+)/g)).map((m) =>
      m[1].toLowerCase()
    );
    const hasExplicitMention =
      Boolean(req.targetAgentIds?.length) ||
      mentionedHandles.includes("all") ||
      mentionedHandles.some((h) =>
        readyAgents.some((a) => a.handle.toLowerCase() === h || a.id.toLowerCase() === h)
      );

    const targets = this.resolveTargets(readyAgents, req.content, req.targetAgentIds, req.scopesByAgent);
    if (req.answersSeqId && targets.length === 0) {
      throw new Error("The agent that asked is no longer available. Check that it is still a member of this room and enabled in the Agent Roster, then answer again.");
    }
    const visibility: EventVisibility = req.visibility ?? "shared";

    const userEvent = this.store.appendEvent({
      sessionId: req.sessionId,
      actorId: "user",
      actorName: "You",
      type: "user_message",
      content: req.content,
      visibility,
      targetAgentId: visibility === "private" && targets.length === 1 ? targets[0].agent.id : undefined,
      metadata:
        req.attachments?.length || req.answersSeqId
          ? { attachments: req.attachments?.length ? req.attachments : undefined, answersSeqId: req.answersSeqId }
          : undefined,
    });
    this.broadcast({ type: "event_created", event: userEvent });

    const attachmentBlock = formatAttachmentsForPrompt(req.attachments);
    const enrichedPrompt = attachmentBlock
      ? `${req.content}\n\n${attachmentBlock}`
      : req.content;

    const snapshotSeqId = userEvent.seqId;
    const transport: DispatchTransport = req.transport ?? "auto";
    const debateRounds = Math.min(MAX_DEBATE_ROUNDS, Math.floor(Number(req.debateRounds) || 0));
    // Scopes and worktrees mean the user is splitting work; private replies cannot be seen by the others
    const isDebate =
      debateRounds > 0 &&
      targets.length > 1 &&
      visibility === "shared" &&
      !req.useWorktrees &&
      !targets.some((t) => t.scopes?.length);
    if (isDebate) {
      const manager = readyAgents.find((a) => a.isManager);
      const runs = this.runDebate({
        session,
        room,
        participants: targets.map((t) => t.agent),
        manager,
        rounds: debateRounds,
        question: enrichedPrompt,
        snapshotSeqId,
        transport,
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.postNote(session, `⚠ The debate stopped because of an error: ${msg}`, visibility);
      });
      return { userEvent, dispatchedAgents: targets.map((t) => t.agent.id), runs };
    }

    const useWorktrees = await this.shouldUseWorktrees(
      session,
      targets.map((t) => t.agent),
      Boolean(req.useWorktrees),
      transport,
      visibility
    );

    const isManagerTurn = !hasExplicitMention && targets.length === 1 && Boolean(targets[0].agent.isManager);
    const managerWorkers = isManagerTurn
      ? readyAgents.filter((a) => a.id !== targets[0].agent.id)
      : undefined;

    const runs = Promise.allSettled(
      targets.map(({ agent, scopes }) =>
        this.runSingleAgent({
          session,
          room,
          agent,
          sharedRequest: targets.length > 1,
          snapshotSeqId,
          taskPrompt: enrichedPrompt,
          visibility,
          // The lead answers for the whole room, so its own files are no limit there
          scopes: scopes ?? (managerWorkers ? undefined : agent.scopes),
          useWorktree: useWorktrees,
          transport,
          managerWorkers,
          allowWorktreeOnDelegation: Boolean(req.useWorktrees),
        })
      )
    );

    return {
      userEvent,
      dispatchedAgents: targets.map((t) => t.agent.id),
      runs,
    };
  }

  /** Openings in parallel, rebuttals one at a time so each agent answers the latest message, then a conclusion. */
  private async runDebate(params: {
    session: SessionInfo;
    room: Room;
    participants: AgentConfig[];
    manager?: AgentConfig;
    rounds: number;
    question: string;
    snapshotSeqId: number;
    transport: DispatchTransport;
  }): Promise<void> {
    const { session, room, participants, manager, rounds, question, snapshotSeqId, transport } = params;
    const debateId = crypto.randomUUID();
    const abortCtrl = new AbortController();
    this.activeRuns.set(debateId, abortCtrl); // so Stop also works between two turns
    const stopped = () => abortCtrl.signal.aborted;

    let active = participants;
    const speak = async (agent: AgentConfig, turn: DebateTurn): Promise<boolean> => {
      const isOpening = turn.phase === "opening";
      const result = await this.runSingleAgent({
        session,
        room,
        agent,
        snapshotSeqId: isOpening ? snapshotSeqId : this.store.getLatestSeqId(session.id),
        taskPrompt: buildDebatePrompt({ turn, rounds, agent, participants, question }),
        visibility: "shared",
        transport,
        debate: turn,
      });
      if (!result.ok && !stopped()) {
        active = active.filter((a) => a !== agent);
        this.postNote(session, `⚠ @${agent.handle} left the debate: ${summarizeFailure(result.error)}`, "shared");
      }
      return result.ok;
    };

    try {
      this.postNote(
        session,
        `⚖ Debate between ${participants.map((a) => a.name).join(", ")}: openings, ${rounds} rebuttal round${
          rounds > 1 ? "s" : ""
        }, then a conclusion. No files will be changed.`,
        "shared"
      );

      await Promise.all(participants.map((a) => speak(a, { phase: "opening" })));

      for (let round = 1; round <= rounds; round++) {
        for (const agent of [...active]) {
          if (stopped()) return;
          if (active.length < 2) break;
          await speak(agent, { phase: "rebuttal", round });
        }
      }
      if (stopped()) return;
      if (active.length < 2) {
        this.postNote(session, `⚠ The debate ended early because ${active.length ? `only @${active[0].handle}` : "no agent"} could answer.`, "shared");
        return;
      }

      const closers = manager ? [manager, ...active.filter((a) => a.id !== manager.id)] : active;
      for (const closer of closers) {
        if ((await speak(closer, { phase: "conclusion" })) || stopped()) return;
      }
    } finally {
      this.endRun(debateId, session.id, stopped());
    }
  }

  private resolveDriver(agent: AgentConfig, transport?: DispatchTransport): AgentConfig["driver"] {
    if (transport === "mcp") return "mcp";
    return transport === "cli" && agent.driver !== "api" ? "cli" : agent.driver;
  }

  private postNote(session: SessionInfo, content: string, visibility: EventVisibility, targetAgentId?: string): void {
    const event = this.store.appendEvent({
      sessionId: session.id,
      actorId: "system",
      actorName: "RebuttalStudio",
      type: "system_note",
      content,
      visibility,
      targetAgentId: visibility === "private" ? targetAgentId : undefined,
    });
    this.broadcast({ type: "event_created", event });
  }

  /**
   * CLI and MCP agents ignore scope locks, so two or more that may edit files in parallel each get a
   * worktree, even when the user did not ask for it.
   */
  private async shouldUseWorktrees(
    session: SessionInfo,
    agents: AgentConfig[],
    requested: boolean,
    transport: DispatchTransport | undefined,
    visibility: EventVisibility
  ): Promise<boolean> {
    if (agents.length < 2) return false;
    if (requested) return true;
    const readOnly = this.approvalGate.getPolicy() === "ask";
    const editors = agents.filter((a) => {
      const driver = this.resolveDriver(a, transport);
      return driver !== "api" && !(readOnly && driver === "cli" && enforcesReadOnly(a));
    });
    if (editors.length < 2) return false;
    if (await canUseWorktrees(session.workspacePath)) {
      this.postNote(
        session,
        "These agents may edit files at the same time, so each one works in its own Git worktree. Review and merge the results in the Git tab.",
        visibility
      );
      return true;
    }
    if (session.projectId) {
      this.postNote(
        session,
        "⚠ These agents share one folder and may overwrite each other's edits. Separate worktrees need the project folder to be the root of a Git repository with at least one commit.",
        visibility
      );
    }
    return false;
  }

  /** CLI and MCP agents are not held back by the approval gate or locks: report what they did instead. */
  private reportUnexpectedChanges(params: {
    session: SessionInfo;
    agent: AgentConfig;
    changed: string[];
    scopes?: string[];
    readOnly: boolean;
    debate?: DebateTurn;
    visibility: EventVisibility;
  }): void {
    const { session, agent, changed, scopes, readOnly, debate, visibility } = params;
    const unexpected = readOnly ? changed : scopes?.length ? changed.filter((f) => !isInScope(f, scopes)) : [];
    if (unexpected.length === 0) return;
    const reason = debate
      ? "although a debate is read-only"
      : readOnly
      ? `although "Ask first" is on`
      : `outside its scope (${scopes!.join(", ")})`;
    const list = unexpected.slice(0, 20).map((f) => `- ${f}`);
    if (unexpected.length > list.length) list.push(`- and ${unexpected.length - list.length} more`);
    this.postNote(
      session,
      `⚠ Files changed while ${agent.name} was running, ${reason}:\n${list.join("\n")}`,
      visibility,
      agent.id
    );
  }

  private async runSingleAgent(params: {
    session: SessionInfo;
    room: Room;
    agent: AgentConfig;
    sharedRequest?: boolean; // Other members got the same request
    snapshotSeqId: number;
    taskPrompt: string;
    visibility: EventVisibility;
    scopes?: string[];
    useWorktree?: boolean;
    transport?: DispatchTransport;
    managerWorkers?: AgentConfig[];
    allowWorktreeOnDelegation?: boolean;
    focusedTaskOnly?: boolean; // Send only taskPrompt, without the shared history
    isolatedRun?: boolean; // Delegated task: leaves the agent's own conversation and cursor untouched
    debate?: DebateTurn; // Read-only turn of a debate
  }): Promise<{ ok: boolean; agentName: string; handle: string; text?: string; filesChanged?: string[]; worktreeBranch?: string; error?: string }> {
    const {
      session,
      room,
      agent,
      sharedRequest,
      snapshotSeqId,
      taskPrompt,
      visibility,
      scopes,
      useWorktree,
      transport,
      managerWorkers,
      allowWorktreeOnDelegation,
      focusedTaskOnly,
      isolatedRun,
      debate,
    } = params;
    // After the opening, the snapshot event is another agent's message rather than the user's request
    const includeSnapshotEvent = Boolean(debate && debate.phase !== "opening");
    const runId = crypto.randomUUID();
    const abortCtrl = new AbortController();
    this.activeRuns.set(runId, abortCtrl);
    const acquiredLockIds: string[] = [];

    let executionPath = session.workspacePath;
    let worktreeBranch: string | undefined;
    const effectiveDriver = this.resolveDriver(agent, transport);
    const readOnly = Boolean(debate) || (effectiveDriver !== "api" && this.approvalGate.getPolicy() === "ask");

    try {
      if (useWorktree) {
        // Fix P1: Never silently fall back to main workspace without locks when worktree creation fails
        const wt = await createWorktree(session.workspacePath, agent.handle);
        executionPath = wt.path;
        worktreeBranch = wt.branch;
      } else if (scopes && scopes.length > 0 && !readOnly) {
        for (const pattern of scopes) {
          const res = this.lockManager.acquire({
            agentId: agent.id,
            agentName: agent.name,
            pattern,
            mode: "write",
          });
          if (!res.ok) {
            throw new Error(
              `Scope conflict on "${pattern}" — already locked by ${res.conflictWith.agentName} (${res.conflictWith.pattern}).`
            );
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

      const events = this.store.listEvents(session.id);
      // Delegated workers report to the manager, and a debate turn must not wait for the user
      const askNote = debate || isolatedRun ? undefined : ASK_USER_INSTRUCTIONS;
      const teamNote =
        debate || managerWorkers ? undefined : buildTeamNote(agent, room.members, Boolean(sharedRequest));
      const gitPermission = debate ? "view" : this.gitPermission;
      const gitAllowed =
        effectiveDriver === "cli" && effectiveGitPermission(agent, gitPermission, readOnly) !== "view";
      const attachedPaths = filterVisibleEvents(events, agent.id, snapshotSeqId)
        .filter((e) => e.actorId === "user")
        .flatMap((e) => e.metadata?.attachments?.map((a) => a.path) ?? []);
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

      callbacks.onChunk("", "thinking");
      const before = effectiveDriver === "api" ? null : await takeWorkspaceSnapshot(executionPath);
      const runDriver = () =>
        effectiveDriver === "api"
          ? runApiAgent({
              sessionId: session.id,
              agent,
              compiled: (() => {
                const compiled = compileForApiAgent({
                  agent,
                  // The triggering message is replaced by taskPrompt, which also carries its attachments
                  events: focusedTaskOnly ? [] : events.filter((e) => includeSnapshotEvent || e.seqId !== snapshotSeqId),
                  workspacePath: executionPath,
                  skills,
                  snapshotSeqId,
                  scopes,
                  extraUserPrompt: taskPrompt,
                });
                if (managerWorkers && managerWorkers.length > 0) {
                  compiled.systemPrompt += `\n\n${buildManagerDelegationAppendix(managerWorkers, room.custom)}`;
                }
                if (teamNote) compiled.systemPrompt += `\n\n${teamNote}`;
                if (askNote) compiled.systemPrompt += `\n\n${askNote}`;
                return compiled;
              })(),
              workspacePath: executionPath,
              skills,
              lockManager: this.lockManager,
              mcpHost: this.mcpHost,
              approvalGate: this.approvalGate,
              attachedPaths,
              readOnly,
              scopes,
              signal: abortCtrl.signal,
              callbacks,
            })
          : effectiveDriver === "mcp"
          ? (() => {
              const cursor = this.store.getAgentCursor(session.id, agent.id);
              const delta = compileDeltaForCliAgent({
                agent,
                events: focusedTaskOnly ? [] : events,
                lastSeenSeqId: cursor.lastSeenSeqId,
                snapshotSeqId,
                taskPrompt,
                scopes,
                hasCliSession: false,
                managerWorkers,
                fixedRoles: room.custom,
                teamNote,
                includeSnapshotEvent,
                readOnly: readOnly && !debate, // debate prompts state their own read-only rule
                askNote,
              });
              return runMcpAgent({
                agent,
                delta,
                workspacePath: executionPath,
                mcpHost: this.mcpHost,
                callbacks,
              });
            })()
          : (() => {
              const cursor = this.store.getAgentCursor(session.id, agent.id);
              const hasCliSession = !isolatedRun && agent.cliPreset === "claude" && Boolean(cursor.cliSessionId);
              const delta = compileDeltaForCliAgent({
                agent,
                events: focusedTaskOnly ? [] : events,
                lastSeenSeqId: cursor.lastSeenSeqId,
                snapshotSeqId,
                taskPrompt,
                scopes,
                hasCliSession,
                managerWorkers,
                fixedRoles: room.custom,
                teamNote,
                includeSnapshotEvent,
                readOnly: readOnly && !debate, // debate prompts state their own read-only rule
                askNote,
                gitNote: debate ? undefined : describeGitPermission(agent, gitPermission, readOnly),
              });
              return runCliAgent({
                agent,
                delta,
                workspacePath: executionPath,
                cliSessionId: isolatedRun ? undefined : cursor.cliSessionId,
                readOnly,
                gitPermission,
                signal: abortCtrl.signal,
                callbacks,
              });
            })();

      let result: DriverResult;
      let changedFiles: string[] = [];
      try {
        if (effectiveDriver === "cli" && agent.cliPreset === "agy") await this.agyLookup?.catch(() => null);
        result = await runDriver().catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          // A debate turn changes nothing, and an agy run without a conversation never started, so both can run again
          const repeatable = debate ? isWorthRetrying(msg) : /empty conversation id/i.test(msg);
          if (!repeatable || abortCtrl.signal.aborted) throw err;
          return runDriver();
        });
      } finally {
        // Also after a failed or stopped run, which may have edited files too
        if (before) {
          changedFiles = await listChangedSince(executionPath, before, readOnly && gitAllowed).catch(() => []);
          this.reportUnexpectedChanges({ session, agent, changed: changedFiles, scopes, readOnly, debate, visibility });
        }
      }
      const filesChanged = result.filesChanged ?? (changedFiles.length > 0 ? changedFiles : undefined);
      const outputFiles = collectOutputFiles({
        text: result.text,
        filesChanged,
        cwd: executionPath,
        workspacePath: session.workspacePath,
      });

      if (result.contextWindow) this.store.saveContextWindow(contextWindowKey(agent), result.contextWindow);
      // Members share the plan and quota of the agent they run on
      const baseAgentId = agent.baseAgentId ?? agent.id;
      if (result.quotaWindows?.length) {
        this.usageTracker.saveProviderQuota(baseAgentId, result.quotaWindows);
      }
      if (agent.driver === "cli" && (agent.cliPreset === "agy" || agent.cliPreset === "claude")) {
        this.refreshLiveQuotasInBackground(session.id, true);
      }
      if (result.usage) {
        this.usageTracker.record(session.id, { ...agent, id: baseAgentId }, result.usage);
        this.broadcast({
          type: "usage_updated",
          summaries: this.getUsageSummaries(session.id),
        });
      }

      const reply = askNote ? extractQuestions(result.text) : { text: result.text, questions: [] };
      const agentEvent = this.store.appendEvent({
        sessionId: session.id,
        actorId: agent.id,
        actorName: agent.name,
        type: "agent_message",
        // Never empty, so other agents and the history still show what was asked
        content: reply.text || reply.questions.map((q) => q.question).join("\n"),
        visibility,
        targetAgentId: visibility === "private" ? agent.id : undefined,
        metadata: {
          questions: reply.questions.length > 0 ? reply.questions : undefined,
          filesChanged,
          outputFiles: outputFiles.length > 0 ? outputFiles : undefined,
          scopeGlobs: scopes,
          worktreeBranch,
          usage: result.usage,
          debate,
          isolatedRun,
        },
      });

      // Fix P0 #4: Advance cursor to snapshotSeqId (NOT agentEvent.seqId) so parallel peers' replies aren't skipped!
      // Focused runs only got a curated prompt, so the shared history stays unread for the next turn.
      if (!isolatedRun) {
        const seenSeqId = focusedTaskOnly
          ? this.store.getAgentCursor(session.id, agent.id).lastSeenSeqId
          : snapshotSeqId;
        this.store.updateAgentCursor(session.id, agent.id, seenSeqId, result.cliSessionId);
      }
      this.broadcast({ type: "event_created", event: agentEvent });
      this.broadcast({
        type: "agent_stream_done",
        sessionId: session.id,
        agentId: agent.id,
        agentName: agent.name,
        runId,
        event: agentEvent,
      });

      this.setAgentState(session.id, agent.id, {
        status: "idle",
        currentTask: undefined,
        activeScopes: undefined,
      });

      // Manager Delegation: slice selective context/files per worker, run in parallel, then auto-synthesize!
      if (managerWorkers && managerWorkers.length > 0) {
        const delegations = parseDelegationTasks(result.text);
        if (delegations.length > 0) {
          const projectRoles =
            session.projectId && !room.custom ? this.store.listProjectRoles(session.projectId) : [];
          const allSessionEvents = this.store.listEvents(session.id);
          const workerTargets = delegations
            .map((d) => {
              const worker = managerWorkers.find(
                (w) =>
                  w.handle.toLowerCase() === d.agent.toLowerCase() ||
                  w.id.toLowerCase() === d.agent.toLowerCase()
              );
              if (!worker) return null;
              const saved = projectRoles.find((r) => r.agentId === worker.id);
              if (!room.custom && session.projectId && saved?.source !== "user" && (d.roleFlag || d.model || d.effort)) {
                this.store.upsertProjectRole({
                  projectId: session.projectId,
                  agentId: worker.id,
                  roleFlag: d.roleFlag || saved?.roleFlag || worker.roleFlag || "Worker",
                  model: d.model ?? saved?.model,
                  effort: d.effort ?? saved?.effort,
                  scopes: d.scopes ?? saved?.scopes,
                  source: "manager",
                });
              }

              // Build curated minimal context package specifically for this worker
              const parts: string[] = [`[Delegated by Manager @${agent.handle}]:\n${d.task}`];
              if (d.context) {
                parts.push(`<manager_curated_context>\n${d.context}\n</manager_curated_context>`);
              }
              if (d.contextSeqIds?.length) {
                const picked = allSessionEvents.filter((e) => d.contextSeqIds!.includes(e.seqId));
                if (picked.length > 0) {
                  parts.push(
                    `<selected_history_events>\n` +
                      picked.map((e) => `#${e.seqId} [${e.actorName}]: ${e.content}`).join("\n\n") +
                      `\n</selected_history_events>`
                  );
                }
              }
              if (d.files?.length) {
                // A model chose these paths: only pass on what it could have read itself
                const readable = d.files.filter((f) =>
                  [session.workspacePath, ...attachedPaths].some((root) =>
                    isPathInside(root, path.resolve(session.workspacePath, f))
                  )
                );
                const fileAttachments = readable.map((f) => {
                  const resolved = path.isAbsolute(f) ? f : path.resolve(session.workspacePath, f);
                  return { path: resolved, name: path.basename(resolved) || f, kind: "file" as const };
                });
                const fileBlock = formatAttachmentsForPrompt(fileAttachments);
                if (fileBlock) parts.push(fileBlock);
              }

              // What the user chose for a worker wins over the Manager's suggestion
              const chosen = room.custom ? worker : saved?.source === "user" ? saved : undefined;
              const suggested = room.custom ? { ...d, model: undefined, effort: undefined } : d;
              const runnable: AgentConfig = {
                ...worker,
                model: chosen?.model || suggested.model || worker.model,
                effort: chosen?.effort || suggested.effort || worker.effort,
                roleFlag: chosen?.roleFlag || suggested.roleFlag || worker.roleFlag,
              };
              return {
                worker: runnable,
                task: d.task,
                curatedPrompt: parts.join("\n\n"),
                scopes: d.scopes ?? worker.scopes,
                roleFlag: room.custom ? runnable.roleFlag : d.roleFlag,
                model: room.custom ? runnable.model : d.model,
                effort: room.custom ? runnable.effort : d.effort,
                filesCount: d.files?.length ?? 0,
                seqCount: d.contextSeqIds?.length ?? 0,
              };
            })
            .filter((x): x is NonNullable<typeof x> => Boolean(x));

          if (workerTargets.length > 0) {
            const delegationNote = this.store.appendEvent({
              sessionId: session.id,
              actorId: "system",
              actorName: "Manager Dispatch",
              type: "system_note",
              content:
                `👑 ${agent.name} delegated ${workerTargets.length} task(s):\n` +
                workerTargets
                  .map(
                    (wt) =>
                      `- @${wt.worker.handle}${wt.roleFlag ? ` [Role: ${wt.roleFlag}]` : ""}${
                        wt.model ? ` (${wt.model}${wt.effort ? ` / ${wt.effort}` : ""})` : ""
                      }${wt.scopes?.length ? ` [${wt.scopes.join(", ")}]` : ""}${
                        wt.filesCount || wt.seqCount
                          ? ` (+${wt.filesCount} files, +${wt.seqCount} msgs)`
                          : ""
                      }: ${wt.task}`
                  )
                  .join("\n"),
              visibility,
            });
            this.broadcast({ type: "event_created", event: delegationNote });

            const workerSnapshot = delegationNote.seqId;
            const isolateWorkers = await this.shouldUseWorktrees(
              session,
              workerTargets.map((wt) => wt.worker),
              Boolean(allowWorktreeOnDelegation),
              transport,
              visibility
            );
            const settled = await Promise.allSettled(
              workerTargets.map((wt) =>
                this.runSingleAgent({
                  session,
                  room,
                  agent: wt.worker,
                  snapshotSeqId: workerSnapshot,
                  taskPrompt: wt.curatedPrompt,
                  visibility,
                  scopes: wt.scopes,
                  useWorktree: isolateWorkers,
                  transport,
                  focusedTaskOnly: true,
                  isolatedRun: true,
                })
              )
            );

            // Auto-Synthesis: have the Manager compile a clean final summary from all worker outputs!
            if (!abortCtrl.signal.aborted) {
              const reportLines = settled.map((s, idx) => {
                const wt = workerTargets[idx];
                if (s.status === "fulfilled" && s.value.ok) {
                  const files = s.value.filesChanged?.length
                    ? ` (files changed: ${s.value.filesChanged.join(", ")})`
                    : "";
                  const branch = s.value.worktreeBranch
                    ? ` (not merged yet, on branch ${s.value.worktreeBranch})`
                    : "";
                  return `### Worker @${wt.worker.handle}${wt.roleFlag ? ` [${wt.roleFlag}]` : ""} — SUCCESS${files}${branch}\n${(
                    s.value.text ?? ""
                  ).slice(0, 2500)}`;
                }
                const errText =
                  s.status === "fulfilled"
                    ? s.value.error ?? "Unknown error"
                    : s.reason instanceof Error
                    ? s.reason.message
                    : String(s.reason);
                return `### Worker @${wt.worker.handle} — ERROR\n${errText}`;
              });

              const synthSnapshot = this.store.getLatestSeqId(session.id);
              await this.runSingleAgent({
                session,
                room,
                agent,
                snapshotSeqId: synthSnapshot,
                taskPrompt:
                  `[MANAGER SYNTHESIS — WORKER REPORTS]\nAll ${workerTargets.length} delegated worker(s) have finished. Summarize what was accomplished, list changed files, highlight any errors or conflicts, and state clear next steps for the user. Do NOT emit another rebuttal-delegate block.\n\n` +
                  reportLines.join("\n\n"),
                visibility,
                transport,
                focusedTaskOnly: true,
              });
            }
          }
        }
      }

      return {
        ok: true,
        agentName: agent.name,
        handle: agent.handle,
        text: result.text,
        filesChanged,
        worktreeBranch,
      };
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
        agentName: agent.name,
        runId,
        error: msg,
      });
      return { ok: false, agentName: agent.name, handle: agent.handle, error: msg };
    } finally {
      this.endRun(runId, session.id, abortCtrl.signal.aborted);
      for (const id of acquiredLockIds) {
        this.lockManager.release(id);
      }
    }
  }
}
