import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  CanonicalEvent,
  EventVisibility,
  FileLockInfo,
  ImportExternalReplyRequest,
  SendMessageRequest,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
} from "@hivemind/shared";
import { discoverSkills } from "./capabilities/skillsLoader.js";
import {
  buildGeminiContextBrief,
  compileDeltaForCliAgent,
  compileForApiAgent,
} from "./compiler/contextCompiler.js";
import { runApiAgent } from "./drivers/apiDriver.js";
import { runCliAgent } from "./drivers/cliDriver.js";
import { EventStore } from "./store/eventStore.js";
import { UsageTracker } from "./usage/usageTracker.js";
import { LockManager } from "./workspace/lockManager.js";

export const DEFAULT_AGENTS: AgentConfig[] = [
  {
    id: "claude-cli",
    name: "Claude Code",
    handle: "claude",
    color: "#f59e0b",
    enabled: true,
    driver: "cli",
    cliPreset: "claude",
    cliCommand: "claude",
    quotaWindowHours: 5,
    quotaCeilingTokens: 500_000,
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    handle: "codex",
    color: "#10b981",
    enabled: true,
    driver: "cli",
    cliPreset: "codex",
    cliCommand: "codex",
    quotaWindowHours: 5,
    quotaCeilingTokens: 500_000,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    handle: "gemini",
    color: "#38bdf8",
    enabled: true,
    driver: "cli",
    cliPreset: "gemini",
    cliCommand: "gemini",
    quotaWindowHours: 24,
    quotaCeilingTokens: 1_000_000,
  },
  {
    id: "qwen-cli",
    name: "Qwen Code",
    handle: "qwen",
    color: "#6366f1",
    enabled: true,
    driver: "cli",
    cliPreset: "qwen",
    cliCommand: "qwen",
    quotaWindowHours: 24,
    quotaCeilingTokens: 1_000_000,
  },
  {
    id: "agy-cli",
    name: "Antigravity",
    handle: "agy",
    color: "#ec4899",
    enabled: true,
    driver: "cli",
    cliPreset: "agy",
    cliCommand: "agy",
    quotaWindowHours: 5,
    quotaCeilingTokens: 500_000,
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
    quotaCeilingUsd: 10,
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
    quotaCeilingUsd: 10,
  },
];

export class HiveOrchestrator extends EventEmitter {
  public readonly store: EventStore;
  public readonly usageTracker: UsageTracker;
  public readonly lockManager: LockManager;
  private runtimeStates = new Map<string, AgentRuntimeState>();

  constructor(dbPath: string) {
    super();
    this.store = new EventStore(dbPath);
    this.usageTracker = new UsageTracker(this.store);
    this.lockManager = new LockManager((locks) => {
      this.broadcast({ type: "locks_updated", locks });
    });

    const existingIds = new Set(this.store.listAgents().map((a) => a.id));
    for (const agent of DEFAULT_AGENTS) {
      if (!existingIds.has(agent.id)) {
        this.store.upsertAgent(agent);
      }
    }
  }

  private broadcast(msg: ServerWsMessage): void {
    this.emit("ws", msg);
  }

  // --- Sessions ---
  listSessions(): SessionInfo[] {
    return this.store.listSessions();
  }

  createSession(title: string, workspacePath: string): SessionInfo {
    return this.store.createSession(title, workspacePath);
  }

  getSession(sessionId: string): SessionInfo | null {
    return this.store.getSession(sessionId);
  }

  updateSessionWorkspace(sessionId: string, workspacePath: string): void {
    this.store.updateSessionWorkspace(sessionId, workspacePath);
  }

  // --- Agents ---
  listAgents(): AgentConfig[] {
    return this.store.listAgents();
  }

  upsertAgent(agent: AgentConfig): AgentConfig {
    this.store.upsertAgent(agent);
    return agent;
  }

  deleteAgent(agentId: string): void {
    this.store.deleteAgent(agentId);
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

  // --- Events & Context ---
  listEvents(sessionId: string): CanonicalEvent[] {
    return this.store.listEvents(sessionId);
  }

  promoteEventVisibility(seqId: number, visibility: EventVisibility): CanonicalEvent | null {
    const updated = this.store.setEventVisibility(seqId, visibility);
    if (updated) {
      this.broadcast({ type: "event_updated", event: updated });
    }
    return updated;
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
    const events = this.store.listEvents(sessionId);
    return buildGeminiContextBrief({
      sessionTitle: session.title,
      workspacePath: session.workspacePath,
      events,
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
        compiled: compileForApiAgent({
          agent,
          events,
          workspacePath: session.workspacePath,
          skills,
        }),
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

  listSkills(sessionId?: string): SkillSummary[] {
    const session = sessionId ? this.store.getSession(sessionId) : null;
    return discoverSkills(session?.workspacePath);
  }

  getUsageSummaries(sessionId?: string): AgentUsageSummary[] {
    return this.usageTracker.getSummaries(this.store.listAgents(), sessionId);
  }

  listLocks(): FileLockInfo[] {
    return this.lockManager.listLocks();
  }

  // --- Mention Routing & Parallel Execution ---
  private resolveTargets(
    content: string,
    explicitTargetIds?: string[],
    explicitScopes?: Record<string, string[]>
  ): Array<{ agent: AgentConfig; scopes?: string[] }> {
    const allAgents = this.store.listAgents().filter((a) => a.enabled);

    if (explicitTargetIds && explicitTargetIds.length > 0) {
      return explicitTargetIds
        .map((id) => allAgents.find((a) => a.id === id))
        .filter((a): a is AgentConfig => Boolean(a))
        .map((agent) => ({ agent, scopes: explicitScopes?.[agent.id] }));
    }

    if (/@all\b/i.test(content)) {
      return allAgents.map((agent) => ({ agent, scopes: explicitScopes?.[agent.id] }));
    }

    // Parse @handle and optional inline parallel scope: @claude [src/api/**, package.json]
    const matched = new Map<string, { agent: AgentConfig; scopes?: string[] }>();
    const regex = /@([a-zA-Z0-9_-]+)(?:\s*\[([^\]]+)\])?/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(content)) !== null) {
      const handle = m[1].toLowerCase();
      const scopeRaw = m[2];
      const agent = allAgents.find(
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

    if (matched.size > 0) {
      return Array.from(matched.values());
    }

    // Default to first enabled agent if no @mention
    return allAgents.length > 0 ? [{ agent: allAgents[0] }] : [];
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

    // Snapshot seqId so all parallel agents see the exact same consistent Blackboard state
    const snapshotSeqId = userEvent.seqId;

    // Fire parallel agent runs asynchronously so HTTP request returns immediately while streaming via WS
    void Promise.allSettled(
      targets.map(({ agent, scopes }) =>
        this.runSingleAgent({
          session,
          agent,
          snapshotSeqId,
          taskPrompt: req.content,
          visibility,
          scopes,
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
  }): Promise<void> {
    const { session, agent, snapshotSeqId, taskPrompt, visibility, scopes } = params;
    const runId = crypto.randomUUID();
    const acquiredLockIds: string[] = [];

    // Acquire scope locks if scopes were declared (Tier 2 Parallel Scope Lock)
    if (scopes && scopes.length > 0) {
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
      activeScopes: scopes,
      lastError: undefined,
    });

    try {
      const events = this.store.listEvents(session.id);
      const skills = discoverSkills(session.workspacePath);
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
            },
          });
          this.broadcast({ type: "event_created", event: ev });
        },
      };

      const result =
        agent.driver === "api"
          ? await runApiAgent({
              agent,
              compiled: compileForApiAgent({
                agent,
                events,
                workspacePath: session.workspacePath,
                skills,
                snapshotSeqId,
                scopes,
              }),
              workspacePath: session.workspacePath,
              skills,
              lockManager: this.lockManager,
              scopes,
              callbacks,
            })
          : await (() => {
              const cursor = this.store.getAgentCursor(session.id, agent.id);
              const delta = compileDeltaForCliAgent({
                agent,
                events,
                lastSeenSeqId: cursor.lastSeenSeqId,
                snapshotSeqId,
                taskPrompt,
                scopes,
              });
              return runCliAgent({
                agent,
                delta,
                workspacePath: session.workspacePath,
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
