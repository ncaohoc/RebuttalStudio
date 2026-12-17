import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  AccountQuota,
  AgentConfig,
  CanonicalEvent,
  EffortLevel,
  EventType,
  EventVisibility,
  ProjectAgentRole,
  ProjectInfo,
  RoomMember,
  SessionInfo,
  UsageSample,
} from "@rebuttal/shared";
import { ensureWorkspaceDir, studioDataDir } from "../workspace/appDirs.js";

export interface UsageRow {
  id: number;
  sessionId: string;
  agentId: string;
  timestamp: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  rateLimitRemainingTokens: number | null;
  rateLimitRemainingRequests: number | null;
  rateLimitResetAt: string | null;
}

export class EventStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        manager_agent_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'shared',
        target_agent_id TEXT,
        metadata_json TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_session_seq
        ON events(session_id, seq_id);

      CREATE TABLE IF NOT EXISTS context_windows (
        model_key TEXT PRIMARY KEY,
        tokens INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_cursors (
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        last_seen_seq_id INTEGER NOT NULL DEFAULT 0,
        cli_session_id TEXT,
        PRIMARY KEY (session_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        rate_limit_remaining_tokens INTEGER,
        rate_limit_remaining_requests INTEGER,
        rate_limit_reset_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_usage_agent_time
        ON usage_records(agent_id, timestamp);

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        agent_id TEXT PRIMARY KEY,
        plan_label TEXT,
        windows_json TEXT NOT NULL,
        source TEXT NOT NULL,
        observed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_agent_roles (
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role_flag TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        scopes_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, agent_id)
      );
    `);

    // Safe migration for existing DBs that predate projects/project_id/manager_agent_id
    try {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN project_id TEXT;`);
    } catch {
      // column already exists
    }
    try {
      this.db.exec(`ALTER TABLE projects ADD COLUMN manager_agent_id TEXT;`);
    } catch {
      // column already exists
    }

    try {
      // Rows written before this column existed are treated as the user's own choice
      this.db.exec(`ALTER TABLE project_agent_roles ADD COLUMN source TEXT NOT NULL DEFAULT 'user';`);
    } catch {
      // column already exists
    }

    for (const table of ["projects", "sessions"]) {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN lineup_json TEXT;`);
      } catch {
        // column already exists
      }
    }

    // Backfill projects for any legacy sessions without project_id
    const legacy = this.db
      .prepare(`SELECT id, workspace_path FROM sessions WHERE project_id IS NULL`)
      .all() as Array<{ id: string; workspace_path: string }>;
    for (const row of legacy) {
      const proj = this.createOrGetProject(row.workspace_path || ".");
      this.db.prepare(`UPDATE sessions SET project_id = ? WHERE id = ?`).run(proj.id, row.id);
    }
  }

  // --- Projects ---
  createOrGetProject(workspacePath: string, customName?: string): ProjectInfo {
    const isChatChit = customName === "__chat_chit__";
    const normalized = isChatChit
      ? path.join(studioDataDir(), "chat-chit")
      : path.resolve(workspacePath || ".");
    if (isChatChit) {
      fs.mkdirSync(normalized, { recursive: true });
    }
    const existing = this.db
      .prepare(`SELECT id, name, path, manager_agent_id, created_at, updated_at FROM projects WHERE path = ?`)
      .get(normalized) as
      | { id: string; name: string; path: string; manager_agent_id: string | null; created_at: string; updated_at: string }
      | undefined;

    if (existing) {
      return {
        id: existing.id,
        name: existing.name,
        path: existing.path,
        managerAgentId: existing.manager_agent_id ?? undefined,
        createdAt: existing.created_at,
        updatedAt: existing.updated_at,
      };
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const name = customName?.trim() || path.basename(normalized) || normalized;
    this.db
      .prepare(
        `INSERT INTO projects (id, name, path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, name, normalized, now, now);

    return { id, name, path: normalized, createdAt: now, updatedAt: now, sessionCount: 0 };
  }

  listProjects(): ProjectInfo[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.name, p.path, p.manager_agent_id, p.created_at, p.updated_at,
                (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id) AS session_count
         FROM projects p
         ORDER BY p.updated_at DESC`
      )
      .all() as Array<{
      id: string;
      name: string;
      path: string;
      manager_agent_id: string | null;
      created_at: string;
      updated_at: string;
      session_count: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      managerAgentId: r.manager_agent_id ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      sessionCount: Number(r.session_count),
    }));
  }

  getProject(projectId: string): ProjectInfo | null {
    const r = this.db
      .prepare(`SELECT id, name, path, manager_agent_id, created_at, updated_at FROM projects WHERE id = ?`)
      .get(projectId) as
      | { id: string; name: string; path: string; manager_agent_id: string | null; created_at: string; updated_at: string }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      managerAgentId: r.manager_agent_id ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  setProjectManager(projectId: string, agentId: string | null): ProjectInfo | null {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE projects SET manager_agent_id = ?, updated_at = ? WHERE id = ?`)
      .run(agentId ?? null, now, projectId);
    return this.getProject(projectId);
  }

  deleteProject(projectId: string): void {
    this.db.prepare(`DELETE FROM sessions WHERE project_id = ?`).run(projectId);
    this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
  }

  /** Moves a project and its rooms to another folder, joining the project that may already be there. */
  moveProject(projectId: string, newPath: string): void {
    const target = path.resolve(newPath);
    const existing = this.db.prepare(`SELECT id FROM projects WHERE path = ?`).get(target) as { id: string } | undefined;
    // A CLI conversation belongs to the folder it started in, so agents read the room's history again
    this.db
      .prepare(`DELETE FROM agent_cursors WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)`)
      .run(projectId);
    this.db
      .prepare(`UPDATE sessions SET project_id = ?, workspace_path = ? WHERE project_id = ?`)
      .run(existing?.id ?? projectId, target, projectId);
    if (existing) this.deleteProject(projectId);
    else this.db.prepare(`UPDATE projects SET path = ? WHERE id = ?`).run(target, projectId);
  }

  // --- Lineups (null: not edited yet) ---
  getLineup(table: "projects" | "sessions", id: string): RoomMember[] | null {
    const row = this.db.prepare(`SELECT lineup_json FROM ${table} WHERE id = ?`).get(id) as
      | { lineup_json: string | null }
      | undefined;
    return row?.lineup_json ? (JSON.parse(row.lineup_json) as RoomMember[]) : null;
  }

  setLineup(table: "projects" | "sessions", id: string, members: RoomMember[] | null): void {
    this.db.prepare(`UPDATE ${table} SET lineup_json = ? WHERE id = ?`).run(members && JSON.stringify(members), id);
  }

  // --- Sessions ---
  createSession(title: string, workspacePath: string, projectId?: string): SessionInfo {
    const project = projectId ? this.getProject(projectId) : null;
    const resolvedProj = project ?? this.createOrGetProject(workspacePath);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        // The room gets its own copy of the project's lineup
        `INSERT INTO sessions (id, project_id, title, workspace_path, created_at, updated_at, lineup_json)
         SELECT ?, id, ?, path, ?, ?, lineup_json FROM projects WHERE id = ?`
      )
      .run(id, title, now, now, resolvedProj.id);
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(now, resolvedProj.id);
    return {
      id,
      projectId: resolvedProj.id,
      title,
      workspacePath: resolvedProj.path,
      createdAt: now,
      updatedAt: now,
    };
  }

  listSessions(projectId?: string): SessionInfo[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              `SELECT id, project_id, title, workspace_path, created_at, updated_at
               FROM sessions WHERE project_id = ? ORDER BY updated_at DESC`
            )
            .all(projectId)
        : this.db
            .prepare(
              `SELECT id, project_id, title, workspace_path, created_at, updated_at
               FROM sessions ORDER BY updated_at DESC`
            )
            .all()
    ) as Array<{
      id: string;
      project_id: string | null;
      title: string;
      workspace_path: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id ?? undefined,
      title: r.title,
      workspacePath: r.workspace_path,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getSession(sessionId: string): SessionInfo | null {
    const r = this.db
      .prepare(
        `SELECT id, project_id, title, workspace_path, created_at, updated_at
         FROM sessions WHERE id = ?`
      )
      .get(sessionId) as
      | {
          id: string;
          project_id: string | null;
          title: string;
          workspace_path: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      projectId: r.project_id ?? undefined,
      title: r.title,
      workspacePath: r.workspace_path,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  updateSessionWorkspace(sessionId: string, workspacePath: string): void {
    const proj = this.createOrGetProject(workspacePath);
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE sessions SET project_id = ?, workspace_path = ?, updated_at = ? WHERE id = ?`)
      .run(proj.id, proj.path, now, sessionId);
  }

  // --- Events ---
  appendEvent(input: {
    sessionId: string;
    actorId: string;
    actorName: string;
    type: EventType;
    content: string;
    visibility?: EventVisibility;
    targetAgentId?: string;
    metadata?: CanonicalEvent["metadata"];
  }): CanonicalEvent {
    const now = new Date().toISOString();
    const visibility: EventVisibility = input.visibility ?? "shared";
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    const result = this.db
      .prepare(
        `INSERT INTO events
         (session_id, timestamp, actor_id, actor_name, type, content, visibility, target_agent_id, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.sessionId,
        now,
        input.actorId,
        input.actorName,
        input.type,
        input.content,
        visibility,
        input.targetAgentId ?? null,
        metadataJson
      );

    this.db
      .prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`)
      .run(now, input.sessionId);

    const event: CanonicalEvent = {
      seqId: Number(result.lastInsertRowid),
      sessionId: input.sessionId,
      timestamp: now,
      actorId: input.actorId,
      actorName: input.actorName,
      type: input.type,
      content: input.content,
      visibility,
      targetAgentId: input.targetAgentId,
      metadata: input.metadata,
    };

    this.projectToWorkspaceFile(input.sessionId);
    return event;
  }

  listEvents(sessionId: string, afterSeqId = 0): CanonicalEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq_id, session_id, timestamp, actor_id, actor_name, type, content, visibility, target_agent_id, metadata_json
         FROM events
         WHERE session_id = ? AND seq_id > ?
         ORDER BY seq_id ASC`
      )
      .all(sessionId, afterSeqId) as Array<{
      seq_id: number;
      session_id: string;
      timestamp: string;
      actor_id: string;
      actor_name: string;
      type: EventType;
      content: string;
      visibility: EventVisibility;
      target_agent_id: string | null;
      metadata_json: string | null;
    }>;

    return rows.map((r) => ({
      seqId: r.seq_id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      actorId: r.actor_id,
      actorName: r.actor_name,
      type: r.type,
      content: r.content,
      visibility: r.visibility,
      targetAgentId: r.target_agent_id ?? undefined,
      metadata: r.metadata_json ? JSON.parse(r.metadata_json) : undefined,
    }));
  }

  getLatestSeqId(sessionId: string): number {
    const row = this.db
      .prepare(`SELECT MAX(seq_id) as max_seq FROM events WHERE session_id = ?`)
      .get(sessionId) as { max_seq: number | null } | undefined;
    return row?.max_seq ?? 0;
  }

  setEventVisibility(seqId: number, visibility: EventVisibility): CanonicalEvent | null {
    this.db
      .prepare(`UPDATE events SET visibility = ? WHERE seq_id = ?`)
      .run(visibility, seqId);
    const r = this.db
      .prepare(
        `SELECT seq_id, session_id, timestamp, actor_id, actor_name, type, content, visibility, target_agent_id, metadata_json
         FROM events WHERE seq_id = ?`
      )
      .get(seqId) as
      | {
          seq_id: number;
          session_id: string;
          timestamp: string;
          actor_id: string;
          actor_name: string;
          type: EventType;
          content: string;
          visibility: EventVisibility;
          target_agent_id: string | null;
          metadata_json: string | null;
        }
      | undefined;
    if (!r) return null;
    this.projectToWorkspaceFile(r.session_id);
    return {
      seqId: r.seq_id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      actorId: r.actor_id,
      actorName: r.actor_name,
      type: r.type,
      content: r.content,
      visibility: r.visibility,
      targetAgentId: r.target_agent_id ?? undefined,
      metadata: r.metadata_json ? JSON.parse(r.metadata_json) : undefined,
    };
  }

  // --- Agent Cursors (for CLI Delta Injection) ---
  getAgentCursor(sessionId: string, agentId: string): { lastSeenSeqId: number; cliSessionId?: string } {
    const r = this.db
      .prepare(
        `SELECT last_seen_seq_id, cli_session_id FROM agent_cursors
         WHERE session_id = ? AND agent_id = ?`
      )
      .get(sessionId, agentId) as
      | { last_seen_seq_id: number; cli_session_id: string | null }
      | undefined;
    return {
      lastSeenSeqId: r?.last_seen_seq_id ?? 0,
      cliSessionId: r?.cli_session_id ?? undefined,
    };
  }

  // --- Context windows reported by CLIs ---
  getContextWindow(modelKey: string): number | undefined {
    const row = this.db.prepare(`SELECT tokens FROM context_windows WHERE model_key = ?`).get(modelKey) as
      | { tokens: number }
      | undefined;
    return row?.tokens;
  }

  saveContextWindow(modelKey: string, tokens: number): void {
    this.db.prepare(`INSERT OR REPLACE INTO context_windows (model_key, tokens) VALUES (?, ?)`).run(modelKey, tokens);
  }

  /** Makes every agent start a new CLI conversation in this room on its next turn. */
  clearAgentCursors(sessionId: string): void {
    this.db.prepare(`DELETE FROM agent_cursors WHERE session_id = ?`).run(sessionId);
  }

  updateAgentCursor(sessionId: string, agentId: string, lastSeenSeqId: number, cliSessionId?: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_cursors (session_id, agent_id, last_seen_seq_id, cli_session_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, agent_id) DO UPDATE SET
           last_seen_seq_id = excluded.last_seen_seq_id,
           cli_session_id = COALESCE(excluded.cli_session_id, agent_cursors.cli_session_id)`
      )
      .run(sessionId, agentId, lastSeenSeqId, cliSessionId ?? null);
  }

  // --- Agents ---
  listAgents(): AgentConfig[] {
    const rows = this.db
      .prepare(`SELECT config_json FROM agents ORDER BY id ASC`)
      .all() as Array<{ config_json: string }>;
    return rows.map((r) => JSON.parse(r.config_json) as AgentConfig);
  }

  upsertAgent(agent: AgentConfig): void {
    this.db
      .prepare(
        `INSERT INTO agents (id, config_json) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json`
      )
      .run(agent.id, JSON.stringify(agent));
  }

  deleteAgent(agentId: string): void {
    this.db.prepare(`DELETE FROM agents WHERE id = ?`).run(agentId);
  }

  // --- Usage ---
  recordUsage(sessionId: string, agentId: string, sample: UsageSample): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO usage_records
         (session_id, agent_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, rate_limit_remaining_tokens, rate_limit_remaining_requests, rate_limit_reset_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        agentId,
        now,
        sample.inputTokens ?? 0,
        sample.outputTokens ?? 0,
        sample.cacheReadTokens ?? 0,
        sample.cacheWriteTokens ?? 0,
        sample.costUsd ?? 0,
        sample.rateLimitRemainingTokens ?? null,
        sample.rateLimitRemainingRequests ?? null,
        sample.rateLimitResetAt ?? null
      );
  }

  listUsageRows(agentId: string, sinceIso?: string): UsageRow[] {
    const rows = sinceIso
      ? (this.db
          .prepare(
            `SELECT * FROM usage_records WHERE agent_id = ? AND timestamp >= ? ORDER BY id ASC`
          )
          .all(agentId, sinceIso) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM usage_records WHERE agent_id = ? ORDER BY id ASC`)
          .all(agentId) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r.id),
      sessionId: String(r.session_id),
      agentId: String(r.agent_id),
      timestamp: String(r.timestamp),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      costUsd: Number(r.cost_usd),
      rateLimitRemainingTokens:
        r.rate_limit_remaining_tokens !== null ? Number(r.rate_limit_remaining_tokens) : null,
      rateLimitRemainingRequests:
        r.rate_limit_remaining_requests !== null ? Number(r.rate_limit_remaining_requests) : null,
      rateLimitResetAt: r.rate_limit_reset_at ? String(r.rate_limit_reset_at) : null,
    }));
  }

  // --- Project Agent Roles (remembered across all threads in a project) ---
  listProjectRoles(projectId: string): ProjectAgentRole[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, agent_id, role_flag, model, effort, scopes_json, source, updated_at
         FROM project_agent_roles WHERE project_id = ?`
      )
      .all(projectId) as Array<{
      project_id: string;
      agent_id: string;
      role_flag: string;
      model: string | null;
      effort: EffortLevel | null;
      scopes_json: string | null;
      source: "user" | "manager";
      updated_at: string;
    }>;
    return rows.map((r) => ({
      projectId: r.project_id,
      agentId: r.agent_id,
      roleFlag: r.role_flag,
      model: r.model ?? undefined,
      effort: r.effort ?? undefined,
      scopes: r.scopes_json ? JSON.parse(r.scopes_json) : undefined,
      source: r.source,
      updatedAt: r.updated_at,
    }));
  }

  /** Replaces the whole role: omitted fields are cleared back to the agent's defaults. */
  upsertProjectRole(role: Omit<ProjectAgentRole, "updatedAt">): ProjectAgentRole {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_agent_roles (project_id, agent_id, role_flag, model, effort, scopes_json, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, agent_id) DO UPDATE SET
           role_flag = excluded.role_flag,
           model = excluded.model,
           effort = excluded.effort,
           scopes_json = excluded.scopes_json,
           source = excluded.source,
           updated_at = excluded.updated_at`
      )
      .run(
        role.projectId,
        role.agentId,
        role.roleFlag,
        role.model ?? null,
        role.effort ?? null,
        role.scopes ? JSON.stringify(role.scopes) : null,
        role.source ?? "user",
        now
      );
    return { ...role, updatedAt: now };
  }

  deleteProjectRole(projectId: string, agentId: string): void {
    this.db.prepare(`DELETE FROM project_agent_roles WHERE project_id = ? AND agent_id = ?`).run(projectId, agentId);
  }

  // --- Quota Snapshots (persisted Plan + 5h/Weekly Windows + Reset Time) ---
  saveQuotaSnapshot(quota: AccountQuota): void {
    this.db
      .prepare(
        `INSERT INTO quota_snapshots (agent_id, plan_label, windows_json, source, observed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           plan_label = COALESCE(excluded.plan_label, quota_snapshots.plan_label),
           windows_json = excluded.windows_json,
           source = excluded.source,
           observed_at = excluded.observed_at`
      )
      .run(
        quota.agentId,
        quota.planLabel ?? null,
        JSON.stringify(quota.windows),
        quota.source,
        quota.observedAt ?? new Date().toISOString()
      );
  }

  getQuotaSnapshot(agentId: string): AccountQuota | null {
    const r = this.db
      .prepare(`SELECT agent_id, plan_label, windows_json, source, observed_at FROM quota_snapshots WHERE agent_id = ?`)
      .get(agentId) as
      | {
          agent_id: string;
          plan_label: string | null;
          windows_json: string;
          source: AccountQuota["source"];
          observed_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      agentId: r.agent_id,
      planLabel: r.plan_label ?? undefined,
      windows: JSON.parse(r.windows_json),
      source: r.source,
      observedAt: r.observed_at,
    };
  }

  // --- Human-readable Blackboard projection (.rebuttal/thread.md) ---
  private projectToWorkspaceFile(sessionId: string): void {
    try {
      const session = this.getSession(sessionId);
      if (!session || !session.workspacePath || !fs.existsSync(session.workspacePath)) return;
      const dir = ensureWorkspaceDir(session.workspacePath);
      const events = this.listEvents(sessionId).filter((e) => e.visibility === "shared");
      const lines: string[] = [
        `# RebuttalStudio Shared Thread — ${session.title}`,
        `> Session ID: \`${session.id}\` | Updated: ${new Date().toISOString()}`,
        "",
      ];
      for (const e of events.slice(-100)) {
        lines.push(`### #${e.seqId} [${e.actorName}] (${e.type}) — ${e.timestamp}`);
        lines.push(e.content);
        lines.push("");
      }
      fs.writeFileSync(path.join(dir, "thread.md"), lines.join("\n"), "utf8");
    } catch {
      // Non-fatal projection error
    }
  }

  close(): void {
    this.db.close();
  }
}
