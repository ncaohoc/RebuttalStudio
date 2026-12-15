import type {
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  CanonicalEvent,
  EventVisibility,
  FileLockInfo,
  SendMessageRequest,
  SessionInfo,
  SkillSummary,
} from "@hivemind/shared";

export interface HiveMindDesktopBridge {
  isDesktop: true;
  pickFolder: () => Promise<string | null>;
  setGeminiBounds: (bounds: { x: number; y: number; width: number; height: number } | null) => void;
  reloadGemini: () => void;
  pasteToGemini: (text: string) => Promise<void>;
}

declare global {
  interface Window {
    hivemindDesktop?: HiveMindDesktopBridge;
  }
}

const API_BASE = "";

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${url}`, {
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  listSessions: () => jsonFetch<{ sessions: SessionInfo[] }>("/api/sessions"),
  createSession: (title: string, workspacePath: string) =>
    jsonFetch<{ session: SessionInfo }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ title, workspacePath }),
    }),
  updateWorkspace: (sessionId: string, workspacePath: string) =>
    jsonFetch<{ session: SessionInfo }>(`/api/sessions/${sessionId}/workspace`, {
      method: "PATCH",
      body: JSON.stringify({ workspacePath }),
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
    jsonFetch<{ agents: AgentConfig[]; states: AgentRuntimeState[] }>(
      `/api/agents${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`
    ),
  upsertAgent: (agent: AgentConfig) =>
    jsonFetch<{ agent: AgentConfig }>("/api/agents", {
      method: "PUT",
      body: JSON.stringify(agent),
    }),
  deleteAgent: (agentId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
    }),
  getUsage: (sessionId?: string) =>
    jsonFetch<{ summaries: AgentUsageSummary[] }>(
      `/api/usage${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`
    ),
  listSkills: (sessionId?: string) =>
    jsonFetch<{ skills: SkillSummary[] }>(
      `/api/skills${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`
    ),
  listLocks: () => jsonFetch<{ locks: FileLockInfo[] }>("/api/locks"),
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
