import type {
  AgentAvailability,
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  ApprovalPolicy,
  ApprovalRequest,
  AttachmentInfo,
  CanonicalEvent,
  EventVisibility,
  FileLockInfo,
  GitPermission,
  GitStatus,
  McpServerConfig,
  McpServerStatus,
  ProjectAgentRole,
  ProjectInfo,
  PullRequestList,
  SendMessageRequest,
  SessionInfo,
  SkillSummary,
  WorktreeInfo,
} from "@hivemind/shared";

export interface HiveMindDesktopBridge {
  isDesktop: true;
  pickFolder: () => Promise<string | null>;
  pickAttachments: (mode: "file" | "folder") => Promise<AttachmentInfo[]>;
  resolveDroppedFiles: (files: File[]) => Promise<AttachmentInfo[]>;
  setGeminiBounds: (bounds: { x: number; y: number; width: number; height: number } | null) => void;
  reloadGemini: () => void;
  pasteToGemini: (text: string) => Promise<void>;
}

declare global {
  interface Window {
    hivemindDesktop?: HiveMindDesktopBridge;
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    // Fastify rejects an empty body declared as JSON (e.g. DELETE), so only send the type with a body
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...init?.headers },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  listProjects: () => jsonFetch<{ projects: ProjectInfo[] }>("/api/projects"),
  openProject: (path: string, name?: string) =>
    jsonFetch<{ project: ProjectInfo }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ path, name }),
    }),
  deleteProject: (projectId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
    }),
  listProjectRoles: (projectId: string) =>
    jsonFetch<{ roles: ProjectAgentRole[] }>(`/api/projects/${encodeURIComponent(projectId)}/roles`),
  upsertProjectRole: (
    projectId: string,
    role: { agentId: string; roleFlag: string; model?: string; effort?: "low" | "medium" | "high"; scopes?: string[] }
  ) =>
    jsonFetch<{ role: ProjectAgentRole }>(`/api/projects/${encodeURIComponent(projectId)}/roles`, {
      method: "PUT",
      body: JSON.stringify(role),
    }),
  deleteProjectRole: (projectId: string, agentId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/roles/${encodeURIComponent(agentId)}`,
      { method: "DELETE" }
    ),
  setManagerAgent: (agentId: string | null) =>
    jsonFetch<{ agents: AgentConfig[] }>("/api/agents/manager", {
      method: "POST",
      body: JSON.stringify({ agentId }),
    }),
  setProjectManager: (projectId: string, agentId: string | null) =>
    jsonFetch<{ project: ProjectInfo | null; agents: AgentConfig[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/manager`,
      {
        method: "POST",
        body: JSON.stringify({ agentId }),
      }
    ),
  stopAllRuns: () =>
    jsonFetch<{ stopped: number }>("/api/runs/stop", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  listSessions: (projectId?: string) =>
    jsonFetch<{ sessions: SessionInfo[] }>(
      `/api/sessions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`
    ),
  createSession: (title: string, workspacePath: string, projectId?: string) =>
    jsonFetch<{ session: SessionInfo }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ title, workspacePath, projectId }),
    }),
  updateWorkspace: (sessionId: string, workspacePath: string) =>
    jsonFetch<{ session: SessionInfo }>(`/api/sessions/${sessionId}/workspace`, {
      method: "PATCH",
      body: JSON.stringify({ workspacePath }),
    }),
  compactSession: (sessionId: string) =>
    jsonFetch<{ event: CanonicalEvent }>(`/api/sessions/${sessionId}/compact`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  listEvents: (sessionId: string) =>
    jsonFetch<{ events: CanonicalEvent[] }>(`/api/sessions/${sessionId}/events`),
  sendMessage: (req: SendMessageRequest) =>
    jsonFetch<{ userEvent: CanonicalEvent; dispatchedAgents: string[] }>("/api/messages", {
      method: "POST",
      body: JSON.stringify(req),
    }),
  setEventVisibility: (seqId: number, visibility: EventVisibility) =>
    jsonFetch<{ event: CanonicalEvent }>(`/api/events/${seqId}/visibility`, {
      method: "PATCH",
      body: JSON.stringify({ visibility }),
    }),
  listAgents: (sessionId?: string) =>
    jsonFetch<{
      agents: AgentConfig[];
      states: AgentRuntimeState[];
      availability: AgentAvailability[];
    }>(`/api/agents${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`),
  rescanAgents: (sessionId?: string) =>
    jsonFetch<{
      agents: AgentConfig[];
      states: AgentRuntimeState[];
      availability: AgentAvailability[];
      summaries: AgentUsageSummary[];
    }>(`/api/agents/rescan${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  installAgentCli: (agentId: string, sessionId?: string) =>
    jsonFetch<{
      ok: boolean;
      output: string;
      agents: AgentConfig[];
      availability: AgentAvailability[];
      summaries: AgentUsageSummary[];
    }>(
      `/api/agents/${encodeURIComponent(agentId)}/install-cli${
        sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""
      }`,
      { method: "POST", body: JSON.stringify({}) }
    ),
  upsertAgent: (agent: AgentConfig) =>
    jsonFetch<{ agent: AgentConfig; availability: AgentAvailability }>("/api/agents", {
      method: "PUT",
      body: JSON.stringify(agent),
    }),
  deleteAgent: (agentId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
    }),
  getUsage: (sessionId?: string, forceRefresh = false) => {
    const qs = new URLSearchParams();
    if (sessionId) qs.set("sessionId", sessionId);
    if (forceRefresh) qs.set("refresh", "1");
    const q = qs.toString();
    return jsonFetch<{ summaries: AgentUsageSummary[] }>(`/api/usage${q ? `?${q}` : ""}`);
  },
  listSkills: (sessionId?: string) =>
    jsonFetch<{ skills: SkillSummary[] }>(
      `/api/skills${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`
    ),
  listLocks: () => jsonFetch<{ locks: FileLockInfo[] }>("/api/locks"),

  // MCP
  listMcp: () => jsonFetch<{ servers: McpServerStatus[] }>("/api/mcp"),
  syncMcp: (sessionId?: string) =>
    jsonFetch<{ servers: McpServerStatus[] }>("/api/mcp/sync", {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    }),
  addMcp: (cfg: McpServerConfig) =>
    jsonFetch<{ servers: McpServerStatus[] }>("/api/mcp", {
      method: "POST",
      body: JSON.stringify(cfg),
    }),
  removeMcp: (name: string) =>
    jsonFetch<{ servers: McpServerStatus[] }>(`/api/mcp/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),

  // Approvals
  getApprovals: () =>
    jsonFetch<{ policy: ApprovalPolicy; pending: ApprovalRequest[]; gitPermission: GitPermission }>("/api/approvals"),
  setGitPermission: (level: GitPermission) =>
    jsonFetch<{ level: GitPermission }>("/api/approvals/git", {
      method: "PATCH",
      body: JSON.stringify({ level }),
    }),
  setApprovalPolicy: (policy: ApprovalPolicy) =>
    jsonFetch<{ policy: ApprovalPolicy }>("/api/approvals/policy", {
      method: "PATCH",
      body: JSON.stringify({ policy }),
    }),
  resolveApproval: (id: string, approved: boolean) =>
    jsonFetch<{ approval: ApprovalRequest | null }>(`/api/approvals/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ approved }),
    }),

  // Repo File Explorer
  listRepoFiles: (sessionId: string, dir = "") =>
    jsonFetch<{
      root: string;
      relDir: string;
      entries: Array<{ name: string; relPath: string; absPath: string; kind: "file" | "folder"; size: number }>;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/fs/list?dir=${encodeURIComponent(dir)}`),
  readRepoFile: (sessionId: string, filePath: string) =>
    jsonFetch<{
      relPath: string;
      absPath: string;
      isBinary: boolean;
      size: number;
      content: string;
      truncated: boolean;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/fs/read?path=${encodeURIComponent(filePath)}`),

  rawFileUrl: (sessionId: string, filePath: string) =>
    `/api/sessions/${encodeURIComponent(sessionId)}/fs/raw?path=${encodeURIComponent(filePath)}`,

  // Git
  getGitStatus: (sessionId: string) =>
    jsonFetch<{ status: GitStatus | null }>(`/api/sessions/${sessionId}/git`),
  listPullRequests: (sessionId: string) =>
    jsonFetch<PullRequestList>(`/api/sessions/${sessionId}/git/pull-requests`),
  syncGit: (sessionId: string, action: "fetch" | "pull") =>
    jsonFetch<{ ok: boolean; output: string }>(`/api/sessions/${sessionId}/git/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // Worktrees
  listWorktrees: (sessionId: string) =>
    jsonFetch<{ worktrees: WorktreeInfo[] }>(`/api/sessions/${sessionId}/worktrees`),
  createWorktree: (sessionId: string, name: string) =>
    jsonFetch<{ worktree: WorktreeInfo }>(`/api/sessions/${sessionId}/worktrees`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  diffWorktree: (wtPath: string) =>
    jsonFetch<{ diff: string }>(`/api/worktrees/diff?path=${encodeURIComponent(wtPath)}`),
  mergeWorktree: (sessionId: string, worktreePath: string, branch: string) =>
    jsonFetch<{ output: string }>(`/api/sessions/${sessionId}/worktrees/merge`, {
      method: "POST",
      body: JSON.stringify({ worktreePath, branch }),
    }),
  removeWorktree: (sessionId: string, worktreePath: string, branch?: string) =>
    jsonFetch<{ ok: boolean }>(`/api/sessions/${sessionId}/worktrees`, {
      method: "DELETE",
      body: JSON.stringify({ worktreePath, branch }),
    }),

  // Gemini Web Bridge & Context Inspector
  buildGeminiBrief: (sessionId: string, question?: string) =>
    jsonFetch<{ brief: string }>("/api/gemini-bridge/brief", {
      method: "POST",
      body: JSON.stringify({ sessionId, question }),
    }),
  importGeminiReply: (sessionId: string, content: string, visibility: EventVisibility) =>
    jsonFetch<{ event: CanonicalEvent }>("/api/gemini-bridge/import", {
      method: "POST",
      body: JSON.stringify({
        sessionId,
        actorId: "gemini-web",
        actorName: "Gemini Web",
        content,
        visibility,
      }),
    }),
  previewContext: (sessionId: string, agentId: string) =>
    jsonFetch<unknown>(
      `/api/context-preview?sessionId=${encodeURIComponent(sessionId)}&agentId=${encodeURIComponent(agentId)}`
    ),
};

export function createWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}
