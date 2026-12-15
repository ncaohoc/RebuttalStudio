import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  EyeOff,
  FileText,
  Flame,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Globe,
  MessageCircle,
  MessageSquare,
  Minimize2,
  Moon,
  Paperclip,
  Plug,
  Plus,
  RefreshCw,
  Send,
  Share2,
  ShieldAlert,
  Sparkles,
  Square,
  Sun,
  Trash2,
  Users,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentAvailability,
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  ApprovalPolicy,
  ApprovalRequest,
  AttachmentInfo,
  CanonicalEvent,
  DispatchTransport,
  DriverKind,
  EffortLevel,
  EventVisibility,
  FileLockInfo,
  McpServerStatus,
  ProjectAgentRole,
  ProjectInfo,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
  WorktreeInfo,
} from "@hivemind/shared";
import { api, createWsUrl } from "./api";
import { AgentModal } from "./components/AgentModal";
import { AgentRosterPage } from "./components/AgentRosterPage";
import { MarkdownView } from "./components/MarkdownView";
import { ProjectRolesTab } from "./components/ProjectRolesTab";
import { RepoExplorerTab } from "./components/RepoExplorerTab";

function formatResetCountdown(resetsAt: string | undefined, nowMs: number): string {
  if (!resetsAt) return "";
  const target = Date.parse(resetsAt);
  if (Number.isNaN(target)) return "";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "Reset elapsed, awaiting update";
  const totalMin = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const clock = new Date(target).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (days > 0) {
    const weekday = new Date(target).toLocaleDateString("en-US", { weekday: "short" });
    return `Resets ${weekday}, ${clock}`;
  }
  return `Resets in ${hours > 0 ? `${hours}h ` : ""}${mins}m (${clock})`;
}

interface StreamLane {
  runId: string;
  agentId: string;
  agentName: string;
  text: string;
  error?: string;
}

type MainView = "cook" | "chat-chit" | "gemini" | "roster";
type RightTab = "usage" | "mcp" | "git" | "context";
const CHAT_CHIT_PROJECT_NAME = "__chat_chit__";

export const App: React.FC = () => {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>("");
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, SessionInfo[]>>({});
  const [projectRoles, setProjectRoles] = useState<Record<string, ProjectAgentRole>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [chatChitProjectId, setChatChitProjectId] = useState<string>("");
  const [chatChitSessions, setChatChitSessions] = useState<SessionInfo[]>([]);
  const [mainView, setMainView] = useState<MainView>("cook");
  const [workspaceSubTab, setWorkspaceSubTab] = useState<"chat" | "files" | "roles">("chat");
  const [events, setEvents] = useState<CanonicalEvent[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentStates, setAgentStates] = useState<Record<string, AgentRuntimeState>>({});
  const [availabilityMap, setAvailabilityMap] = useState<Record<string, AgentAvailability>>({});
  const [installingAgentId, setInstallingAgentId] = useState<string | null>(null);
  const [usageSummaries, setUsageSummaries] = useState<AgentUsageSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [locks, setLocks] = useState<FileLockInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>("ask");
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [selectedDiff, setSelectedDiff] = useState<string>("");
  const [lanes, setLanes] = useState<Record<string, StreamLane>>({});

  const [composerText, setComposerText] = useState("");
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [visibility, setVisibility] = useState<EventVisibility>("shared");
  const [useWorktrees, setUseWorktrees] = useState(false);
  const [transport, setTransport] = useState<DispatchTransport>("auto");
  const [rightTab, setRightTab] = useState<RightTab>("usage");
  const [showRightPanel, setShowRightPanel] = useState(true);
  const [editingAgent, setEditingAgent] = useState<AgentConfig | "new" | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    localStorage.getItem("hivemind-theme") === "light" ? "light" : "dark"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("hivemind-theme", theme);
  }, [theme]);

  // MCP Add form
  const [mcpName, setMcpName] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");

  // Gemini Web Bridge state
  const [geminiBrief, setGeminiBrief] = useState("");
  const [importText, setImportText] = useState("");
  const [importVisibility, setImportVisibility] = useState<EventVisibility>("private");
  const [statusToast, setStatusToast] = useState<string | null>(null);

  // Context Inspector state
  const [inspectAgentId, setInspectAgentId] = useState<string>("");
  const [compiledPreview, setCompiledPreview] = useState<string>("");

  const threadEndRef = useRef<HTMLDivElement>(null);
  const geminiHostRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const activeSessionIdRef = useRef(activeSessionId);
  const agentsRef = useRef(agents);
  activeSessionIdRef.current = activeSessionId;
  agentsRef.current = agents;
  const isDesktop = Boolean(window.hivemindDesktop?.isDesktop);

  // Auto-grow composer textarea up to 220px, then scroll
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxH = 220;
    const nextH = Math.min(el.scrollHeight, maxH);
    el.style.height = `${Math.max(24, nextH)}px`;
    el.style.overflowY = el.scrollHeight > maxH ? "auto" : "hidden";
  }, [composerText]);

  // Client-side countdown ticker (every 30s, zero API calls)
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // Load saved Project Role Flags whenever activeProjectId changes
  useEffect(() => {
    if (!activeProjectId) return;
    api
      .listProjectRoles(activeProjectId)
      .then(({ roles }) => {
        const map: Record<string, ProjectAgentRole> = {};
        for (const r of roles) map[r.agentId] = r;
        setProjectRoles(map);
      })
      .catch(() => {});
  }, [activeProjectId]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  const activeSession = useMemo(
    () =>
      sessions.find((s) => s.id === activeSessionId) ??
      chatChitSessions.find((s) => s.id === activeSessionId) ??
      null,
    [sessions, chatChitSessions, activeSessionId]
  );

  const readyAgents = useMemo(
    () => agents.filter((a) => a.enabled && availabilityMap[a.id]?.available),
    [agents, availabilityMap]
  );

  const notify = (msg: string) => {
    setStatusToast(msg);
    setTimeout(() => setStatusToast((prev) => (prev === msg ? null : prev)), 3500);
  };

  // Bootstrap
  useEffect(() => {
    (async () => {
      const [
        { projects: pList },
        { agents: aList, states, availability },
        { locks: lList },
        { servers: mList },
        { policy, pending },
      ] = await Promise.all([
        api.listProjects(),
        api.listAgents(),
        api.listLocks(),
        api.listMcp(),
        api.getApprovals(),
      ]);

      // Separate dedicated Chat-Chit bucket from Cook coding projects
      let chatProj = pList.find((p) => p.name === CHAT_CHIT_PROJECT_NAME) ?? null;
      if (!chatProj) {
        const createdChat = await api.openProject(".hivemind-chat-chit", CHAT_CHIT_PROJECT_NAME);
        chatProj = createdChat.project;
      }
      setChatChitProjectId(chatProj.id);

      let cookProjects = pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME);
      if (cookProjects.length === 0) {
        const createdProj = await api.openProject(".", "Default Project");
        cookProjects = [createdProj.project];
      }
      setProjects(cookProjects);
      const firstProj = cookProjects[0];
      setActiveProjectId(firstProj.id);
      setExpandedProjects({ [firstProj.id]: true });

      const allSessionsMap: Record<string, SessionInfo[]> = {};
      await Promise.all(
        cookProjects.map(async (p) => {
          const { sessions: list } = await api.listSessions(p.id);
          allSessionsMap[p.id] = list;
        })
      );

      let firstSessions = allSessionsMap[firstProj.id] ?? [];
      if (firstSessions.length === 0) {
        const created = await api.createSession("Session 1", firstProj.path, firstProj.id);
        firstSessions = [created.session];
        allSessionsMap[firstProj.id] = firstSessions;
      }
      setSessionsByProject(allSessionsMap);
      setSessions(firstSessions);
      setActiveSessionId(firstSessions[0].id);

      const { sessions: ccList } = await api.listSessions(chatProj.id);
      if (ccList.length === 0) {
        const createdCc = await api.createSession("Chat 1", chatProj.path, chatProj.id);
        setChatChitSessions([createdCc.session]);
      } else {
        setChatChitSessions(ccList);
      }

      setAgents(aList);
      if (aList[0]) setInspectAgentId(aList[0].id);

      const stateMap: Record<string, AgentRuntimeState> = {};
      for (const st of states) stateMap[st.agentId] = st;
      setAgentStates(stateMap);

      const availMap: Record<string, AgentAvailability> = {};
      for (const av of availability) availMap[av.agentId] = av;
      setAvailabilityMap(availMap);

      setLocks(lList);
      setMcpServers(mList);
      setApprovalPolicy(policy);
      setPendingApprovals(pending);
    })().catch((err) => console.error("Bootstrap error:", err));
  }, []);

  // Session-scoped data (clear stale stream lanes when switching thread)
  useEffect(() => {
    if (!activeSessionId) return;
    setLanes({});
    (async () => {
      const [{ events: evs }, { summaries }, { skills: sks }, { worktrees: wts }] = await Promise.all([
        api.listEvents(activeSessionId),
        api.getUsage(activeSessionId),
        api.listSkills(activeSessionId),
        api.listWorktrees(activeSessionId).catch(() => ({ worktrees: [] })),
      ]);
      setEvents(evs);
      setUsageSummaries(summaries);
      setSkills(sks);
      setWorktrees(wts);
    })().catch(console.error);
  }, [activeSessionId]);

  // Auto-reconnecting WebSocket (stable connection — does not reconnect when agents change)
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(createWsUrl());
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as ServerWsMessage;
          const curSession = activeSessionIdRef.current;
          if (msg.type === "event_created") {
            setEvents((prev) =>
              msg.event.sessionId === curSession
                ? [...prev.filter((e) => e.seqId !== msg.event.seqId), msg.event]
                : prev
            );
            // Refresh project roles if Manager just dispatched workers
            if (msg.event.actorId === "system" && msg.event.actorName === "Manager Dispatch" && activeProjectId) {
              api.listProjectRoles(activeProjectId).then(({ roles }) => {
                const map: Record<string, ProjectAgentRole> = {};
                for (const r of roles) map[r.agentId] = r;
                setProjectRoles(map);
              }).catch(() => {});
            }
          } else if (msg.type === "event_updated") {
            setEvents((prev) => prev.map((e) => (e.seqId === msg.event.seqId ? msg.event : e)));
          } else if (msg.type === "agent_state") {
            setAgentStates((prev) => ({ ...prev, [msg.state.agentId]: msg.state }));
          } else if (msg.type === "availability_updated") {
            const map: Record<string, AgentAvailability> = {};
            for (const av of msg.availability) map[av.agentId] = av;
            setAvailabilityMap(map);
          } else if (msg.type === "agent_stream_chunk") {
            if (msg.sessionId !== curSession) return;
            setLanes((prev) => {
              const cur = prev[msg.runId] ?? {
                runId: msg.runId,
                agentId: msg.agentId,
                agentName: msg.agentName,
                text: "",
              };
              return { ...prev, [msg.runId]: { ...cur, text: cur.text + msg.chunk } };
            });
          } else if (msg.type === "agent_stream_done") {
            if (msg.sessionId !== curSession) return;
            setLanes((prev) => {
              const copy = { ...prev };
              if (msg.error) {
                copy[msg.runId] = {
                  runId: msg.runId,
                  agentId: msg.agentId,
                  agentName: agentsRef.current.find((a) => a.id === msg.agentId)?.name ?? msg.agentId,
                  text: copy[msg.runId]?.text ?? "",
                  error: msg.error,
                };
              } else {
                delete copy[msg.runId];
              }
              return copy;
            });
          } else if (msg.type === "locks_updated") {
            setLocks(msg.locks);
          } else if (msg.type === "usage_updated") {
            setUsageSummaries(msg.summaries);
          } else if (msg.type === "mcp_updated") {
            setMcpServers(msg.servers);
          } else if (msg.type === "approval_requested") {
            setPendingApprovals((prev) => [...prev.filter((p) => p.id !== msg.approval.id), msg.approval]);
          } else if (msg.type === "approval_resolved") {
            setPendingApprovals((prev) => prev.filter((p) => p.id !== msg.approval.id));
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (!closed) retryTimer = setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, [activeProjectId]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length, Object.keys(lanes).length]);

  // Sync Electron embedded Gemini WebView bounds (mounts full-size inside the dedicated Gemini Web view!)
  useEffect(() => {
    if (!isDesktop || !window.hivemindDesktop) return;
    const updateBounds = () => {
      if (mainView !== "gemini" || editingAgent !== null || !geminiHostRef.current) {
        window.hivemindDesktop?.setGeminiBounds(null);
        return;
      }
      const rect = geminiHostRef.current.getBoundingClientRect();
      window.hivemindDesktop?.setGeminiBounds({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    };
    updateBounds();
    const ro = new ResizeObserver(updateBounds);
    if (geminiHostRef.current) ro.observe(geminiHostRef.current);
    window.addEventListener("resize", updateBounds);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", updateBounds);
      window.hivemindDesktop?.setGeminiBounds(null);
    };
  }, [isDesktop, mainView, editingAgent]);

  const handleSend = async () => {
    if ((!composerText.trim() && attachments.length === 0) || !activeSessionId) return;
    if (readyAgents.length === 0) {
      notify("No installed/configured agents enabled. Install a CLI or add an API key first.");
      return;
    }
    const text = composerText.trim() || "Please inspect the attached file(s)/folder(s).";
    try {
      await api.sendMessage({
        sessionId: activeSessionId,
        content: text,
        visibility,
        useWorktrees,
        transport,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
      setComposerText("");
      setAttachments([]);
    } catch (err: unknown) {
      notify(`Send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleComposerDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    let resolved: AttachmentInfo[] = [];
    if (window.hivemindDesktop?.resolveDroppedFiles) {
      resolved = await window.hivemindDesktop.resolveDroppedFiles(files);
    } else {
      for (const f of files) {
        const legacyPath = (f as File & { path?: string }).path;
        if (legacyPath) {
          resolved.push({
            path: legacyPath,
            name: f.name || legacyPath,
            kind: f.type === "" && f.size === 0 ? "folder" : "file",
          });
        }
      }
    }

    if (resolved.length > 0) {
      setAttachments((prev) => {
        const seen = new Set(prev.map((x) => x.path));
        return [...prev, ...resolved.filter((d) => !seen.has(d.path))];
      });
      notify(`Attached ${resolved.length} item(s).`);
    } else {
      notify("Drag-and-drop requires HiveMindStudio Desktop (Electron) or use the File/Folder buttons.");
    }
  };

  const handlePickAttachments = async (mode: "file" | "folder") => {
    if (window.hivemindDesktop?.pickAttachments) {
      const picked = await window.hivemindDesktop.pickAttachments(mode);
      if (picked.length > 0) {
        setAttachments((prev) => {
          const seen = new Set(prev.map((x) => x.path));
          return [...prev, ...picked.filter((p) => !seen.has(p.path))];
        });
      }
      return;
    }
    const raw = window.prompt(
      mode === "folder" ? "Enter folder path to attach:" : "Enter file path to attach:",
      activeProject?.path ?? ""
    );
    if (!raw?.trim()) return;
    const p = raw.trim();
    const name = p.split(/[\\/]/).filter(Boolean).pop() || p;
    setAttachments((prev) =>
      prev.some((x) => x.path === p) ? prev : [...prev, { path: p, name, kind: mode }]
    );
  };

  const handleToggleManager = async (agent: AgentConfig) => {
    if (!activeProjectId) return;
    const avail = availabilityMap[agent.id];
    if (!avail?.available) {
      notify(`Cannot set ${agent.name} as Manager: ${avail?.reason ?? "Not available"}`);
      return;
    }
    const isCurrentProjManager = activeProject?.managerAgentId === agent.id;
    const nextId = isCurrentProjManager ? null : agent.id;
    const res = await api.setProjectManager(activeProjectId, nextId);
    if (res.project) {
      setProjects((prev) => prev.map((p) => (p.id === res.project!.id ? { ...p, ...res.project } : p)));
    }
    setAgents(res.agents);
    notify(
      nextId
        ? `👑 ${agent.name} is now Manager for project "${activeProject?.name ?? ""}"`
        : `Cleared Manager flag for project "${activeProject?.name ?? ""}"`
    );
  };

  const handleStopRuns = async () => {
    const { stopped } = await api.stopAllRuns();
    setLanes({});
    notify(`Stopped ${stopped} active agent run(s).`);
  };

  const handleSwitchAgentDriver = async (agent: AgentConfig, nextDriver: DriverKind) => {
    if (agent.driver === nextDriver) return;
    const res = await api.upsertAgent({
      ...agent,
      driver: nextDriver,
      mcpServerName: agent.mcpServerName || agent.handle,
      cliCommand: agent.cliCommand || agent.cliPreset || agent.handle,
    });
    setAgents((prev) => prev.map((a) => (a.id === res.agent.id ? res.agent : a)));
    setAvailabilityMap((prev) => ({ ...prev, [res.agent.id]: res.availability }));
    notify(
      `${res.agent.name} switched to ${nextDriver.toUpperCase()} (${
        res.availability.available ? "Ready" : res.availability.reason
      })`
    );
  };

  const handleRescanAgents = async () => {
    setRescanning(true);
    try {
      const res = await api.rescanAgents(activeSessionId);
      setAgents(res.agents);
      const map: Record<string, AgentAvailability> = {};
      for (const av of res.availability) map[av.agentId] = av;
      setAvailabilityMap(map);
      setUsageSummaries(res.summaries);
      const readyCount = res.availability.filter((a) => a.available).length;
      notify(`Detected ${readyCount} available agent(s) on this machine.`);
    } finally {
      setRescanning(false);
    }
  };

  const handleToggleAgent = async (agent: AgentConfig) => {
    const avail = availabilityMap[agent.id];
    if (!avail?.available) {
      notify(`Cannot enable ${agent.name}: ${avail?.reason ?? "Not installed or missing API key"}`);
      return;
    }
    const res = await api.upsertAgent({ ...agent, enabled: !agent.enabled });
    setAgents((prev) => prev.map((a) => (a.id === res.agent.id ? res.agent : a)));
    setAvailabilityMap((prev) => ({ ...prev, [res.agent.id]: res.availability }));
  };

  const handleSaveAgent = async (
    agent: AgentConfig,
    roleUpdate?: { roleFlag: string; model?: string; effort?: EffortLevel; scopes?: string[] }
  ) => {
    const res = await api.upsertAgent(agent);
    setAgents((prev) => {
      const exists = prev.some((a) => a.id === res.agent.id);
      return exists ? prev.map((a) => (a.id === res.agent.id ? res.agent : a)) : [...prev, res.agent];
    });
    setAvailabilityMap((prev) => ({ ...prev, [res.agent.id]: res.availability }));
    if (roleUpdate && activeProjectId) {
      const { role } = await api.upsertProjectRole(activeProjectId, {
        agentId: res.agent.id,
        ...roleUpdate,
      });
      setProjectRoles((prev) => ({ ...prev, [role.agentId]: role }));
    }
    const { summaries } = await api.getUsage(activeSessionId);
    setUsageSummaries(summaries);
  };

  const handleSelectProject = async (project: ProjectInfo, targetSessionId?: string) => {
    setActiveProjectId(project.id);
    setExpandedProjects((prev) => ({ ...prev, [project.id]: true }));
    const { sessions: sList } = await api.listSessions(project.id);
    let list = sList;
    if (list.length === 0) {
      const created = await api.createSession("Session 1", project.path, project.id);
      list = [created.session];
    }
    setSessionsByProject((prev) => ({ ...prev, [project.id]: list }));
    setSessions(list);
    setActiveSessionId(targetSessionId ?? list[0].id);
    setMainView("cook");
  };

  const handleNewSessionInProject = async (project: ProjectInfo) => {
    const existing = sessionsByProject[project.id] ?? [];
    const { session } = await api.createSession(`Session ${existing.length + 1}`, project.path, project.id);
    const updatedList = [session, ...existing];
    setSessionsByProject((prev) => ({ ...prev, [project.id]: updatedList }));
    setActiveProjectId(project.id);
    setExpandedProjects((prev) => ({ ...prev, [project.id]: true }));
    setSessions(updatedList);
    setActiveSessionId(session.id);
    setEvents([]);
    setMainView("cook");
    setWorkspaceSubTab("chat");
    const { projects: pList } = await api.listProjects();
    setProjects(pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME));
  };

  const handleSwitchToChatChit = async () => {
    setMainView("chat-chit");
    if (chatChitSessions.length > 0) {
      if (!chatChitSessions.some((s) => s.id === activeSessionId)) {
        setActiveSessionId(chatChitSessions[0].id);
      }
    } else if (chatChitProjectId) {
      const { session } = await api.createSession("Chat 1", ".", chatChitProjectId);
      setChatChitSessions([session]);
      setActiveSessionId(session.id);
    }
  };

  const handleNewChatChit = async () => {
    if (!chatChitProjectId) return;
    const { session } = await api.createSession(
      `Chat ${chatChitSessions.length + 1}`,
      ".",
      chatChitProjectId
    );
    setChatChitSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
    setEvents([]);
  };

  const handleOpenProject = async () => {
    let picked: string | null = null;
    if (window.hivemindDesktop?.pickFolder) {
      picked = await window.hivemindDesktop.pickFolder();
    } else {
      picked = window.prompt("Enter project folder path:", activeProject?.path ?? ".");
    }
    if (!picked?.trim()) return;
    const { project } = await api.openProject(picked.trim());
    const { projects: pList } = await api.listProjects();
    setProjects(pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME));
    await handleSelectProject(project);
    notify(`Opened project: ${project.name}`);
  };

  const handleDeleteProject = async (projectId: string) => {
    const target = projects.find((p) => p.id === projectId);
    if (
      !window.confirm(
        `Remove project "${target?.name ?? projectId}" from HiveMindStudio?\nAll conversation threads in this project will be deleted (files on disk are untouched).`
      )
    ) {
      return;
    }
    await api.deleteProject(projectId);
    const { projects: pList } = await api.listProjects();
    const filtered = pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME);
    setProjects(filtered);
    if (activeProjectId === projectId && filtered[0]) {
      await handleSelectProject(filtered[0]);
    }
  };

  const handleInstallAgentCli = async (agent: AgentConfig) => {
    setInstallingAgentId(agent.id);
    notify(`Installing ${agent.name} CLI via npm... this may take 20-60s.`);
    try {
      const res = await api.installAgentCli(agent.id, activeSessionId);
      setAgents(res.agents);
      const map: Record<string, AgentAvailability> = {};
      for (const av of res.availability) map[av.agentId] = av;
      setAvailabilityMap(map);
      setUsageSummaries(res.summaries);
      notify(res.ok ? `Installed ${agent.name} CLI successfully!` : res.output.slice(0, 180));
    } catch (err: unknown) {
      notify(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setInstallingAgentId(null);
    }
  };

  const handleNewSession = async () => {
    const proj = activeProject;
    const wsPath = proj?.path ?? activeSession?.workspacePath ?? ".";
    const { session } = await api.createSession(`Thread ${sessions.length + 1}`, wsPath, proj?.id);
    setSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
    setEvents([]);
    const { projects: pList } = await api.listProjects();
    setProjects(pList);
  };

  const handleChangeWorkspace = async () => {
    await handleOpenProject();
  };

  const handleCompact = async () => {
    if (!activeSessionId) return;
    await api.compactSession(activeSessionId);
    notify("Created Context Compaction Checkpoint — older events summarized to save tokens.");
  };

  const handleSendContextToGemini = async () => {
    if (!activeSessionId) return;
    const { brief } = await api.buildGeminiBrief(activeSessionId, composerText.trim() || undefined);
    setGeminiBrief(brief);
    setMainView("gemini");
    if (window.hivemindDesktop?.pasteToGemini) {
      await window.hivemindDesktop.pasteToGemini(brief);
      notify("Copied Shared Context brief — press Ctrl+V in Gemini Web!");
    } else {
      await navigator.clipboard.writeText(brief).catch(() => {});
      notify("Copied Shared Context brief to clipboard for Gemini Web!");
    }
  };

  const handleImportGeminiReply = async () => {
    if (!activeSessionId || !importText.trim()) return;
    await api.importGeminiReply(activeSessionId, importText.trim(), importVisibility);
    setImportText("");
    notify(
      importVisibility === "private"
        ? "Saved Gemini Web reply privately (0 tokens leaked)."
        : "Shared Gemini Web reply into Blackboard!"
    );
  };

  const handleAddMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpCommand.trim()) return;
    const args = mcpArgs
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const { servers } = await api.addMcp({ name: mcpName.trim(), command: mcpCommand.trim(), args });
    setMcpServers(servers);
    setMcpName("");
    setMcpCommand("");
    setMcpArgs("");
    notify("Added MCP server.");
  };

  const handleInspectContext = async (agentId: string) => {
    setInspectAgentId(agentId);
    if (!activeSessionId || !agentId) return;
    const res = await api.previewContext(activeSessionId, agentId);
    setCompiledPreview(JSON.stringify(res, null, 2));
  };

  const refreshWorktrees = async () => {
    if (!activeSessionId) return;
    const { worktrees: wts } = await api.listWorktrees(activeSessionId).catch(() => ({ worktrees: [] }));
    setWorktrees(wts);
  };

  const usageByAgent = useMemo(() => {
    const map: Record<string, AgentUsageSummary> = {};
    for (const u of usageSummaries) map[u.agentId] = u;
    return map;
  }, [usageSummaries]);

  return (
    <div className="studio-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div className="brand">
            <img src="/logo.svg" alt="HiveMindStudio" width={24} height={24} />
            <span>HiveMindStudio</span>
          </div>
          <div className="driver-toggle" style={{ height: 28, alignItems: "center" }}>
            <button
              type="button"
              className={mainView === "cook" ? "active-cli" : ""}
              style={{ fontSize: 11, padding: "5px 10px", display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => {
                setMainView("cook");
                if (activeProject && !sessions.some((s) => s.id === activeSessionId) && sessions[0]) {
                  setActiveSessionId(sessions[0].id);
                }
              }}
              title="Cook — Projects, coding sessions, roles, worktrees, and MCP"
            >
              <Flame size={12} /> Cook
            </button>
            <button
              type="button"
              className={mainView === "chat-chit" ? "active-cli" : ""}
              style={{ fontSize: 11, padding: "5px 10px", display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => void handleSwitchToChatChit()}
              title="Chat-Chit — Standalone multi-agent conversations outside coding projects"
            >
              <MessageCircle size={12} /> Chat-Chit
            </button>
            <button
              type="button"
              className={mainView === "gemini" ? "active-mcp" : ""}
              style={{ fontSize: 11, padding: "5px 10px", display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => setMainView("gemini")}
              title="Gemini Web — Dedicated full-view embedded gemini.google.com (0 token cost)"
            >
              <Globe size={12} /> Gemini Web
            </button>
            <button
              type="button"
              className={mainView === "roster" ? "active-mcp" : ""}
              style={{ fontSize: 11, padding: "5px 10px", display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => setMainView("roster")}
              title="Agent Roster — Global setup for CLIs, MCP agents, API keys, and quotas"
            >
              <Bot size={12} /> Roster ({readyAgents.length}/{agents.length})
            </button>
          </div>
          <button
            className="workspace-pill"
            onClick={handleChangeWorkspace}
            title="Open or switch to another project folder"
          >
            <FolderOpen size={13} color="var(--cyan)" />
            <span>{activeProject?.name ?? activeSession?.workspacePath ?? "."}</span>
          </button>
        </div>

        {/* Live Usage Strip — Unified % used + Plan label */}
        <div className="usage-strip">
          {readyAgents.map((a) => {
            const u = usageByAgent[a.id];
            const used = u?.usedPercent;
            const usedColor =
              used === undefined ? "#cbd5e1" : used < 70 ? "#10b981" : used < 90 ? "#f59e0b" : "#f43f5e";
            return (
              <div
                key={a.id}
                className="usage-chip"
                title={`${a.name}${u?.planLabel ? ` [${u.planLabel}]` : ""}: ${u?.windowTotalTokens?.toLocaleString() ?? 0} tok (${u?.windowHours ?? 5}h)`}
              >
                <span className="agent-dot" style={{ background: a.color }} />
                <span>
                  {activeProject?.managerAgentId === a.id ? "👑 " : ""}@{a.handle}
                </span>
                {u?.planLabel && <span style={{ color: "#94a3b8", fontSize: 10 }}>[{u.planLabel}]</span>}
                <strong style={{ color: usedColor }}>
                  {used !== undefined
                    ? `${used}%${used >= 90 ? " ⚠" : ""}`
                    : `${(u?.windowTotalTokens ?? 0).toLocaleString()} tok`}
                </strong>
              </div>
            );
          })}
          {readyAgents.length === 0 && (
            <span style={{ fontSize: 11, color: "#94a3b8" }}>No active agents — install a CLI or configure an API key</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          >
            {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
          </button>
          {(mainView === "cook" || mainView === "chat-chit") && (
            <button
              className="btn btn-cyan"
              onClick={() => setShowRightPanel((v) => !v)}
              title="Toggle right inspector panel (Usage, MCP, Git, Context)"
            >
              <Activity size={13} />
              <span>{showRightPanel ? "Hide Inspector" : "Inspector"}</span>
            </button>
          )}
        </div>
      </header>

      {statusToast && <div className="toast-floating">{statusToast}</div>}

      <div className="studio-body">
        {mainView === "roster" ? (
          <AgentRosterPage
            agents={agents}
            agentStates={agentStates}
            availabilityMap={availabilityMap}
            usageByAgent={usageByAgent}
            rescanning={rescanning}
            installingAgentId={installingAgentId}
            onRescan={() => void handleRescanAgents()}
            onAddAgent={() => setEditingAgent("new")}
            onEditAgent={(a) => setEditingAgent(a)}
            onToggleAgent={(a) => void handleToggleAgent(a)}
            onSwitchDriver={(a, next) => void handleSwitchAgentDriver(a, next)}
            onInstallCli={(a) => void handleInstallAgentCli(a)}
          />
        ) : mainView === "gemini" ? (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, background: "var(--bg-0)" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "8px 16px",
                borderBottom: "1px solid var(--border)",
                background: "var(--bg-1)",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Globe size={15} color="var(--cyan)" />
                <strong>Gemini Web</strong>
                <span style={{ fontSize: 11, color: "var(--text-2)" }}>
                  Free Q&amp;A using your Google account (0 token leak to other agents)
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className="btn btn-sm btn-cyan"
                  onClick={handleSendContextToGemini}
                  title="Copy Shared Context from active session to clipboard and focus Gemini Web"
                >
                  <Sparkles size={11} /> Send Context
                </button>
                {isDesktop ? (
                  <button
                    className="btn btn-sm"
                    onClick={() => window.hivemindDesktop?.reloadGemini()}
                    title="Reload embedded Gemini Web page"
                  >
                    <RefreshCw size={11} /> Reload
                  </button>
                ) : (
                  <a
                    className="btn btn-sm"
                    href="https://gemini.google.com"
                    target="_blank"
                    rel="noreferrer"
                    style={{ textDecoration: "none" }}
                  >
                    <Globe size={11} /> Open gemini.google.com
                  </a>
                )}
              </div>
            </div>

            <div style={{ flex: 1, display: "flex", minHeight: 0, padding: 12, gap: 12 }}>
              <div ref={geminiHostRef} className="gemini-host-box" style={{ flex: 1 }}>
                {isDesktop ? (
                  <span>Loading embedded Gemini Web...</span>
                ) : (
                  <div style={{ padding: 16, textAlign: "center", fontSize: 12, width: "100%", overflow: "hidden" }}>
                    <p style={{ margin: "0 0 8px", color: "var(--text-1)" }}>
                      Run <strong>HiveMindStudio Desktop</strong> to embed <code>gemini.google.com</code> directly here.
                    </p>
                    {geminiBrief && (
                      <pre className="code-block" style={{ maxHeight: 360, textAlign: "left" }}>
                        {geminiBrief}
                      </pre>
                    )}
                  </div>
                )}
              </div>

              <div
                style={{
                  width: 300,
                  flexShrink: 0,
                  background: "var(--bg-1)",
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <strong style={{ fontSize: 13 }}>Import Reply to Session</strong>
                <div style={{ fontSize: 11, color: "var(--text-2)" }}>
                  Target: <strong>{activeSession?.title ?? "Active session"}</strong>
                </div>
                <div className="field">
                  <label>Visibility</label>
                  <select
                    value={importVisibility}
                    onChange={(e) => setImportVisibility(e.target.value as EventVisibility)}
                  >
                    <option value="private">Private (0 token leak)</option>
                    <option value="shared">Shared (all agents see)</option>
                  </select>
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label>Paste Gemini Web Answer</label>
                  <textarea
                    style={{ flex: 1, minHeight: 160, resize: "none" }}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    placeholder="Paste useful answer from Gemini Web here..."
                  />
                </div>
                <button className="btn btn-primary" onClick={handleImportGeminiReply}>
                  Save Reply to Session
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Left Sidebar: Cook (Projects -> Sessions Tree) OR Chat-Chit (Standalone Sessions) */}
            <aside className="sidebar">
              {mainView === "chat-chit" ? (
                <div className="sidebar-section" style={{ borderBottom: "none" }}>
                  <div className="section-header">
                    <span>Chat-Chit ({chatChitSessions.length})</span>
                    <button
                      className="btn btn-sm"
                      onClick={() => void handleNewChatChit()}
                      title="Start a new standalone conversation"
                    >
                      <Plus size={11} /> New
                    </button>
                  </div>
                  {chatChitSessions.map((s) => (
                    <div
                      key={s.id}
                      className={`session-item ${s.id === activeSessionId ? "active" : ""}`}
                      onClick={() => setActiveSessionId(s.id)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <MessageCircle size={12} color={s.id === activeSessionId ? "var(--cyan)" : "var(--text-2)"} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {s.title}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <>
                  <div className="sidebar-section">
                    <div className="section-header">
                      <span>Cook · Projects ({projects.length})</span>
                      <button
                        className="btn btn-sm"
                        onClick={handleOpenProject}
                        title="Open a new project folder"
                      >
                        <Plus size={11} /> Open
                      </button>
                    </div>

                {projects.map((p) => {
                  const isExpanded = expandedProjects[p.id] ?? p.id === activeProjectId;
                  const projSessions = sessionsByProject[p.id] ?? (p.id === activeProjectId ? sessions : []);
                  return (
                    <div key={p.id} style={{ marginBottom: 6 }}>
                      <div
                        className={`session-item ${p.id === activeProjectId ? "active" : ""}`}
                        onClick={() => void handleSelectProject(p)}
                        title={p.path}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flex: 1 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: 0, border: "none", background: "transparent" }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedProjects((prev) => ({ ...prev, [p.id]: !isExpanded }));
                            }}
                            title={isExpanded ? "Collapse sessions" : "Expand sessions"}
                          >
                            {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </button>
                          <FolderOpen size={12} color={p.id === activeProjectId ? "var(--cyan)" : "var(--text-2)"} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>
                            {p.name}
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: "1px 4px", border: "none", background: "transparent" }}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleNewSessionInProject(p);
                            }}
                            title={`Create a new session inside "${p.name}"`}
                          >
                            <Plus size={11} />
                          </button>
                          {projects.length > 1 && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: "1px 3px", border: "none", background: "transparent" }}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteProject(p.id);
                              }}
                              title="Remove project from list"
                            >
                              <X size={10} />
                            </button>
                          )}
                        </div>
                      </div>

                      {isExpanded && (
                        <div style={{ paddingLeft: 18, marginTop: 2 }}>
                          {projSessions.map((s) => (
                            <div
                              key={s.id}
                              className={`session-item ${s.id === activeSessionId ? "active" : ""}`}
                              style={{ padding: "5px 8px", fontSize: 12 }}
                              onClick={() => void handleSelectProject(p, s.id)}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                <MessageSquare size={11} color="var(--text-2)" />
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {s.title}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="sidebar-section" style={{ borderBottom: "none" }}>
                <div className="section-header">
                  <span>Skills ({skills.length})</span>
                  <Wrench size={11} />
                </div>
                {skills.length === 0 ? (
                  <div style={{ fontSize: 11, color: "var(--text-2)" }}>
                    Place <code>SKILL.md</code> in <code>.hivemind/skills</code> or <code>~/.claude/skills</code>
                  </div>
                ) : (
                  skills.slice(0, 12).map((s) => (
                    <div key={s.name} style={{ fontSize: 11, marginBottom: 6 }}>
                      <div style={{ color: "var(--text-0)", fontWeight: 600 }}>{s.name}</div>
                      <div style={{ color: "var(--text-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {s.description}
                      </div>
                    </div>
                  ))
                )}
              </div>
                </>
              )}
            </aside>

            {/* Center Workspace: Sub-tabs [Chat | Roles & Manager] */}
            <main className="main-column">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "6px 16px",
                  borderBottom: "1px solid var(--border)",
                  background: "var(--bg-1)",
                  gap: 10,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, fontSize: 12 }}>
                  <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {mainView === "chat-chit" ? "Chat-Chit" : activeProject?.name ?? "Project"}
                  </strong>
                  <span style={{ color: "var(--text-2)" }}>/</span>
                  <span style={{ color: "var(--text-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {activeSession?.title ?? "Session"}
                  </span>
                </div>

                {mainView === "cook" && (
                  <div className="driver-toggle" style={{ height: 26, alignItems: "center" }}>
                    <button
                      type="button"
                      className={workspaceSubTab === "chat" ? "active-cli" : ""}
                      style={{ fontSize: 11, padding: "4px 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                      onClick={() => setWorkspaceSubTab("chat")}
                      title="Shared Blackboard chat for this session"
                    >
                      <MessageSquare size={11} /> Chat
                    </button>
                    <button
                      type="button"
                      className={workspaceSubTab === "files" ? "active-cli" : ""}
                      style={{ fontSize: 11, padding: "4px 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                      onClick={() => setWorkspaceSubTab("files")}
                      title="Browse project repository files and inspect code"
                    >
                      <FolderOpen size={11} /> Files
                    </button>
                    <button
                      type="button"
                      className={workspaceSubTab === "roles" ? "active-mcp" : ""}
                      style={{ fontSize: 11, padding: "4px 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                      onClick={() => setWorkspaceSubTab("roles")}
                      title="Configure Manager, Role Flags, Model, Effort, and Scopes for this project"
                    >
                      <Users size={11} /> Roles &amp; Manager
                    </button>
                  </div>
                )}
              </div>

              {mainView === "cook" && workspaceSubTab === "files" ? (
                <RepoExplorerTab
                  sessionId={activeSessionId}
                  projectName={activeProject?.name ?? "Project"}
                  onAttachToChat={(att) => {
                    setAttachments((prev) =>
                      prev.some((x) => x.path === att.path) ? prev : [...prev, att]
                    );
                    setWorkspaceSubTab("chat");
                    notify(`Attached "${att.name}" to Chat.`);
                  }}
                />
              ) : mainView === "cook" && workspaceSubTab === "roles" ? (
                <ProjectRolesTab
                  project={activeProject}
                  readyAgents={readyAgents}
                  projectRoles={projectRoles}
                  onToggleManager={handleToggleManager}
                  onSaveRole={async (agentId, role) => {
                    if (!activeProjectId) return;
                    const { role: saved } = await api.upsertProjectRole(activeProjectId, {
                      agentId,
                      ...role,
                    });
                    setProjectRoles((prev) => ({ ...prev, [saved.agentId]: saved }));
                    notify(`Saved role "${saved.roleFlag}" for project "${activeProject?.name ?? ""}"`);
                  }}
                  onOpenRoster={() => setMainView("roster")}
                />
              ) : (
                <>
          <div className="thread-scroll">
            {events.length === 0 && (
              <div style={{ textAlign: "center", marginTop: 48, color: "#94a3b8" }}>
                <img src="/logo.svg" alt="" width={44} height={44} style={{ marginBottom: 10 }} />
                <h3 style={{ margin: "0 0 6px", color: "#f1f5f9" }}>HiveMindStudio Shared Blackboard</h3>
                <p style={{ margin: 0, fontSize: 12 }}>
                  Tag enabled agents (<code>@agy</code>, <code>@claude</code>, <code>@codex</code>,{" "}
                  <code>@gemini</code>, <code>@qwen</code>) or run in parallel with scopes:{" "}
                  <code>@claude [src/api/**] ... @codex [src/ui/**] ...</code>
                </p>
              </div>
            )}

            {events.map((ev) => (
              <div
                key={ev.seqId}
                className={`event-card ${ev.actorId === "user" ? "user" : ""} ${
                  ev.visibility === "private" ? "private" : ""
                }`}
              >
                <div className="event-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong>{ev.actorName}</strong>
                    <span style={{ fontSize: 11, color: "#64748b" }}>#{ev.seqId}</span>
                    <span className={`badge ${ev.visibility === "private" ? "badge-private" : "badge-shared"}`}>
                      {ev.type === "checkpoint_summary" ? "checkpoint" : ev.visibility}
                    </span>
                    {ev.metadata?.worktreeBranch && (
                      <span className="badge badge-cli">{ev.metadata.worktreeBranch}</span>
                    )}
                    {ev.metadata?.usage && (
                      <span style={{ fontSize: 10, color: "#94a3b8" }}>
                        {(ev.metadata.usage.inputTokens + ev.metadata.usage.outputTokens).toLocaleString()} tok
                      </span>
                    )}
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      api.setEventVisibility(ev.seqId, ev.visibility === "private" ? "shared" : "private")
                    }
                    title={
                      ev.visibility === "private"
                        ? "Promote to Shared Context so all peer agents can read it"
                        : "Make Private so peer agents do not spend tokens reading it"
                    }
                  >
                    {ev.visibility === "private" ? <Share2 size={11} /> : <EyeOff size={11} />}
                    <span>{ev.visibility === "private" ? "Share" : "Hide"}</span>
                  </button>
                </div>
                {ev.metadata?.attachments && ev.metadata.attachments.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8, alignItems: "center" }}>
                    {ev.metadata.attachments.map((att) =>
                      att.previewDataUrl ? (
                        <img
                          key={att.path}
                          src={att.previewDataUrl}
                          alt={att.name}
                          title={`${att.name}\n${att.path}`}
                          style={{
                            width: 56,
                            height: 56,
                            objectFit: "cover",
                            borderRadius: 8,
                            border: "1px solid var(--border)",
                            display: "block",
                          }}
                        />
                      ) : (
                        <span
                          key={att.path}
                          className="usage-chip"
                          style={{ padding: "2px 7px", fontSize: 10 }}
                          title={att.path}
                        >
                          {att.kind === "folder" ? <FolderOpen size={10} /> : <FileText size={10} />}
                          <span>{att.name}</span>
                        </span>
                      )
                    )}
                  </div>
                )}
                <MarkdownView content={ev.content} />
              </div>
            ))}

            {/* Parallel Streaming Lanes (dismissible error lanes) */}
            {Object.keys(lanes).length > 0 && (
              <div className="parallel-lanes">
                {Object.values(lanes).map((lane) => (
                  <div key={lane.runId} className="lane-card">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                      <strong style={{ color: "#38bdf8" }}>{lane.agentName} (Live)</strong>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ fontSize: 11, color: lane.error ? "#f43f5e" : "#10b981" }}>
                          {lane.error ? "Error" : "Streaming..."}
                        </span>
                        {lane.error && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: "1px 4px" }}
                            onClick={() =>
                              setLanes((prev) => {
                                const c = { ...prev };
                                delete c[lane.runId];
                                return c;
                              })
                            }
                          >
                            <X size={10} />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="lane-card-body">
                      <MarkdownView content={lane.error ? lane.error : lane.text || "..."} />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div ref={threadEndRef} />
          </div>

          {/* Interactive Approval Gate Banner */}
          {pendingApprovals.length > 0 && (
            <div
              style={{
                background: "rgba(245, 158, 11, 0.12)",
                borderTop: "1px solid rgba(245, 158, 11, 0.45)",
                padding: "8px 16px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                maxHeight: "30vh",
                overflowY: "auto",
              }}
            >
              {pendingApprovals.map((req) => (
                <div
                  key={req.id}
                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}
                >
                  <div style={{ fontSize: 12, minWidth: 0, overflowWrap: "anywhere" }}>
                    <ShieldAlert size={13} color="#fbbf24" style={{ verticalAlign: "middle", marginRight: 6 }} />
                    <strong>{req.agentName}</strong> wants to run <code>{req.toolName}</code>{" "}
                    <span style={{ color: "#94a3b8" }}>{JSON.stringify(req.args).slice(0, 120)}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => void api.resolveApproval(req.id, true)}
                    >
                      <Check size={11} /> Approve
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => void api.resolveApproval(req.id, false)}
                    >
                      <X size={11} /> Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Composer (supports drag & drop of files and folders anywhere on the composer) */}
          <div
            className="composer"
            style={
              isDraggingOver
                ? {
                    outline: "2px dashed var(--cyan)",
                    outlineOffset: -4,
                    background: "rgba(56, 189, 248, 0.08)",
                  }
                : undefined
            }
            onDragEnter={(e) => {
              e.preventDefault();
              setIsDraggingOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              if (!isDraggingOver) setIsDraggingOver(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDraggingOver(false);
              }
            }}
            onDrop={(e) => void handleComposerDrop(e)}
          >
            <div className="composer-bar">
              <div className="mention-chips">
                {readyAgents.map((a) => (
                  <button
                    key={a.id}
                    className="btn btn-sm"
                    onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${a.handle} `)}
                    title={`Insert @${a.handle} to address ${a.name} directly`}
                  >
                    @{a.handle}
                  </button>
                ))}
                {readyAgents.length > 1 && (
                  <button
                    className="btn btn-sm"
                    onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@all `)}
                    title="Dispatch to all enabled agents in parallel"
                  >
                    @all
                  </button>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <div className="driver-toggle" style={{ height: 24, alignItems: "center" }} title="Override agent dispatch transport for this turn">
                  <button
                    type="button"
                    className={transport === "auto" ? "active-cli" : ""}
                    style={{ fontSize: 10, padding: "4px 7px" }}
                    onClick={() => setTransport("auto")}
                    title="Auto: use each agent's own selected CLI/MCP/API mode"
                  >
                    Auto
                  </button>
                  <button
                    type="button"
                    className={transport === "cli" ? "active-cli" : ""}
                    style={{ fontSize: 10, padding: "4px 7px" }}
                    onClick={() => setTransport("cli")}
                    title="CLI: force this turn to invoke agents via local CLI"
                  >
                    CLI
                  </button>
                  <button
                    type="button"
                    className={transport === "mcp" ? "active-mcp" : ""}
                    style={{ fontSize: 10, padding: "4px 7px" }}
                    onClick={() => setTransport("mcp")}
                    title="MCP: force this turn to invoke agents via connected MCP servers"
                  >
                    MCP
                  </button>
                </div>
                <button
                  className={`btn btn-sm ${approvalPolicy === "ask" ? "btn-cyan" : ""}`}
                  onClick={async () => {
                    const next: ApprovalPolicy = approvalPolicy === "ask" ? "auto" : "ask";
                    await api.setApprovalPolicy(next);
                    setApprovalPolicy(next);
                  }}
                  title="Tool approval gate for API agents: Ask before file writes/shell/MCP, or Auto-approve"
                >
                  <ShieldAlert size={11} />
                  <span>Gate: {approvalPolicy === "ask" ? "Ask" : "Auto"}</span>
                </button>
                <button
                  className={`btn btn-sm ${useWorktrees ? "btn-cyan" : ""}`}
                  onClick={() => setUseWorktrees((v) => !v)}
                  title="Isolate parallel agents in separate Git Worktrees to avoid file conflicts"
                >
                  <GitBranch size={11} />
                  <span>Worktrees: {useWorktrees ? "On" : "Off"}</span>
                </button>
                <button
                  className={`btn btn-sm ${visibility === "private" ? "btn-cyan" : ""}`}
                  onClick={() => setVisibility((v) => (v === "shared" ? "private" : "shared"))}
                  title="Shared: visible to all agents; Private: only the target agent sees it (zero token leak)"
                >
                  {visibility === "private" ? <EyeOff size={11} /> : <Eye size={11} />}
                  <span>{visibility === "private" ? "Private" : "Shared"}</span>
                </button>
                <button
                  className="btn btn-sm"
                  onClick={handleCompact}
                  title="Compact older messages into a checkpoint summary to reduce token usage"
                >
                  <Minimize2 size={11} /> Compact
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => void handlePickAttachments("file")}
                  title="Attach one or more files to this message"
                >
                  <Paperclip size={11} /> File
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => void handlePickAttachments("folder")}
                  title="Attach one or more folders to this message"
                >
                  <FolderPlus size={11} /> Folder
                </button>
                <button
                  className="btn btn-sm btn-cyan"
                  onClick={handleSendContextToGemini}
                  title="Copy current Shared Context brief and focus Gemini Web for free technical Q&A"
                >
                  <Sparkles size={11} /> Gemini Web
                </button>
              </div>
            </div>

            {isDraggingOver && (
              <div
                style={{
                  fontSize: 12,
                  color: "var(--cyan)",
                  fontWeight: 600,
                  textAlign: "center",
                  padding: "4px 0",
                }}
              >
                Drop files or folders here to attach
              </div>
            )}

            <div className="composer-input-row">
              <div className="composer-box">
                {attachments.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    {attachments.map((att) =>
                      att.previewDataUrl ? (
                        <div
                          key={att.path}
                          style={{ position: "relative", width: 52, height: 52, flexShrink: 0 }}
                          title={`${att.name}\n${att.path}`}
                        >
                          <img
                            src={att.previewDataUrl}
                            alt={att.name}
                            style={{
                              width: 52,
                              height: 52,
                              objectFit: "cover",
                              borderRadius: 8,
                              border: "1px solid var(--border)",
                              display: "block",
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => setAttachments((prev) => prev.filter((x) => x.path !== att.path))}
                            title="Remove attachment"
                            style={{
                              position: "absolute",
                              top: -5,
                              right: -5,
                              width: 17,
                              height: 17,
                              borderRadius: "50%",
                              border: "1px solid var(--border)",
                              background: "var(--bg-1)",
                              color: "var(--text-0)",
                              cursor: "pointer",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              padding: 0,
                            }}
                          >
                            <X size={10} />
                          </button>
                        </div>
                      ) : (
                        <span
                          key={att.path}
                          className="usage-chip"
                          style={{ padding: "3px 8px", fontSize: 11 }}
                          title={att.path}
                        >
                          {att.kind === "folder" ? (
                            <FolderOpen size={11} color="var(--cyan)" />
                          ) : (
                            <FileText size={11} color="var(--amber)" />
                          )}
                          <span>{att.name}</span>
                          <button
                            type="button"
                            style={{
                              background: "transparent",
                              border: "none",
                              color: "var(--text-2)",
                              cursor: "pointer",
                              padding: 0,
                              display: "inline-flex",
                            }}
                            onClick={() => setAttachments((prev) => prev.filter((x) => x.path !== att.path))}
                            title="Remove attachment"
                          >
                            <X size={11} />
                          </button>
                        </span>
                      )
                    )}
                  </div>
                )}

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={composerText}
                  onChange={(e) => {
                    const el = e.target;
                    const val = el.value;
                    const pos = el.selectionStart ?? val.length;
                    const lineStart = val.lastIndexOf("\n", pos - 1) + 1;
                    const beforeCursorOnLine = val.slice(lineStart, pos);

                    // Auto-convert leading "+ " or "- " into a clean bullet "• "
                    const bulletMatch = beforeCursorOnLine.match(/^(\s*)[+-]\s$/);
                    if (bulletMatch) {
                      const indent = bulletMatch[1];
                      const nextVal = `${val.slice(0, lineStart)}${indent}• ${val.slice(pos)}`;
                      setComposerText(nextVal);
                      const nextPos = lineStart + indent.length + 2;
                      requestAnimationFrame(() => {
                        textareaRef.current?.setSelectionRange(nextPos, nextPos);
                      });
                      return;
                    }
                    setComposerText(val);
                  }}
                  onKeyDown={(e) => {
                    // Enter that confirms an IME composition (e.g. Vietnamese Telex) must not send or edit
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                      return;
                    }
                    if (e.key === "Enter" && e.shiftKey) {
                      const el = e.currentTarget;
                      const pos = el.selectionStart ?? composerText.length;
                      const end = el.selectionEnd ?? pos;
                      const lineStart = composerText.lastIndexOf("\n", pos - 1) + 1;
                      const lineBeforeCursor = composerText.slice(lineStart, pos);

                      // Continue bullet ("• ", "- ", "* ") or numbered list ("1. ")
                      const bulletLine = lineBeforeCursor.match(/^(\s*)(•|-|\*)\s(.*)$/);
                      const numLine = lineBeforeCursor.match(/^(\s*)(\d+)\.\s(.*)$/);

                      if (bulletLine) {
                        e.preventDefault();
                        const [, indent, marker, rest] = bulletLine;
                        if (rest.trim() === "") {
                          // Empty bullet line -> exit list cleanly
                          const nextVal = `${composerText.slice(0, lineStart)}${composerText.slice(end)}`;
                          setComposerText(nextVal);
                          requestAnimationFrame(() => {
                            textareaRef.current?.setSelectionRange(lineStart, lineStart);
                          });
                        } else {
                          const insert = `\n${indent}${marker} `;
                          const nextVal = `${composerText.slice(0, pos)}${insert}${composerText.slice(end)}`;
                          setComposerText(nextVal);
                          const nextPos = pos + insert.length;
                          requestAnimationFrame(() => {
                            textareaRef.current?.setSelectionRange(nextPos, nextPos);
                          });
                        }
                      } else if (numLine) {
                        e.preventDefault();
                        const [, indent, numStr, rest] = numLine;
                        if (rest.trim() === "") {
                          const nextVal = `${composerText.slice(0, lineStart)}${composerText.slice(end)}`;
                          setComposerText(nextVal);
                          requestAnimationFrame(() => {
                            textareaRef.current?.setSelectionRange(lineStart, lineStart);
                          });
                        } else {
                          const insert = `\n${indent}${Number(numStr) + 1}. `;
                          const nextVal = `${composerText.slice(0, pos)}${insert}${composerText.slice(end)}`;
                          setComposerText(nextVal);
                          const nextPos = pos + insert.length;
                          requestAnimationFrame(() => {
                            textareaRef.current?.setSelectionRange(nextPos, nextPos);
                          });
                        }
                      }
                    }
                  }}
                  placeholder="Ask an available agent, or run parallel scopes: @claude [src/api/**] task A @codex [src/ui/**] task B"
                />
              </div>
              <button
                className="btn btn-primary"
                style={{ height: 42, padding: "0 16px" }}
                onClick={handleSend}
                title="Send message (Enter to send, Shift+Enter for newline)"
              >
                <Send size={14} /> Send
              </button>
              {(Object.values(lanes).some((l) => !l.error) ||
                Object.values(agentStates).some((s) => s.status === "working")) && (
                <button
                  className="btn"
                  style={{ height: 42, borderColor: "#f43f5e", color: "#fb7185" }}
                  onClick={() => void handleStopRuns()}
                  title="Stop all currently running agents"
                >
                  <Square size={13} /> Stop
                </button>
              )}
                </div>
              </div>
                </>
              )}
            </main>

            {/* Right Panel */}
        {showRightPanel && (
          <aside className="right-panel">
            <div className="panel-tabs">
              <button
                className={`panel-tab ${rightTab === "usage" ? "active" : ""}`}
                onClick={() => setRightTab("usage")}
                title="Subscription plan, 5h & weekly usage, reset countdown, and cost breakdown"
              >
                <Activity size={12} /> Usage
              </button>
              {mainView === "cook" && (
                <>
                  <button
                    className={`panel-tab ${rightTab === "mcp" ? "active" : ""}`}
                    onClick={() => setRightTab("mcp")}
                    title="Shared MCP Host — connect MCP servers once for all agents"
                  >
                    <Plug size={12} /> MCP ({mcpServers.filter((s) => s.connected).length})
                  </button>
                  <button
                    className={`panel-tab ${rightTab === "git" ? "active" : ""}`}
                    onClick={() => {
                      setRightTab("git");
                      void refreshWorktrees();
                    }}
                    title="Parallel Git Worktrees, Diff viewer, and 1-click Merge"
                  >
                    <GitBranch size={12} /> Git ({worktrees.length})
                  </button>
                </>
              )}
              <button
                className={`panel-tab ${rightTab === "context" ? "active" : ""}`}
                onClick={() => {
                  setRightTab("context");
                  if (inspectAgentId) void handleInspectContext(inspectAgentId);
                }}
                title="Context Inspector — preview the exact compiled prompt for each agent"
              >
                <Code2 size={12} /> Ctx
              </button>
            </div>

            <div className="panel-body">
              {rightTab === "usage" && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 11, color: "#94a3b8" }}>
                      Combines Studio runs + local CLI logs (~/.claude, ~/.codex).
                    </span>
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        const { summaries } = await api.getUsage(activeSessionId, true);
                        setUsageSummaries(summaries);
                        notify("Refreshed live quota & usage.");
                      }}
                      title="Fetch fresh live quota from provider CLIs and local logs"
                    >
                      <RefreshCw size={11} /> Refresh
                    </button>
                  </div>
                  {usageSummaries.map((u) => {
                    const windows = u.quota?.windows ?? [];
                    const barColor = (pct: number) => (pct < 70 ? "#10b981" : pct < 90 ? "#f59e0b" : "#f43f5e");
                    return (
                      <div key={u.agentId} className="agent-card" style={{ opacity: u.available ? 1 : 0.55 }}>
                        <div className="agent-card-top">
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <strong>{u.agentName}</strong>
                            {u.planLabel && <span className="badge badge-private">{u.planLabel}</span>}
                          </div>
                          <span className={`badge ${u.available ? "badge-shared" : "badge-cli"}`}>
                            {!u.available
                              ? "Unavailable"
                              : u.usedPercent !== undefined
                              ? `${u.usedPercent}% used`
                              : u.source}
                          </span>
                        </div>

                        {u.available &&
                          windows.map((w, idx) => (
                            <div key={w.label || `${w.kind}-${idx}`} style={{ marginTop: idx === 0 ? 8 : 6 }}>
                              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, gap: 6 }}>
                                <span>
                                  {w.label || (w.kind === "weekly" ? "Weekly (7d)" : w.kind === "five_hour" ? "5h window" : "Window")}
                                </span>
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  {w.usedPercent !== undefined && <strong>{w.usedPercent}%</strong>}
                                  {w.resetsAt && (
                                    <span style={{ color: "var(--text-2)", fontSize: 10 }}>
                                      {formatResetCountdown(w.resetsAt, nowMs)}
                                    </span>
                                  )}
                                </div>
                              </div>
                              {w.usedPercent !== undefined && (
                                <div className="progress-track">
                                  <div
                                    className="progress-fill"
                                    style={{
                                      width: `${Math.min(100, w.usedPercent)}%`,
                                      background: barColor(w.usedPercent),
                                    }}
                                  />
                                </div>
                              )}
                            </div>
                          ))}

                        <div style={{ fontSize: 11, color: "var(--text-1)", marginTop: 7, lineHeight: 1.55 }}>
                          <div>
                            {u.windowHours}h: <strong>{u.windowTotalTokens.toLocaleString()}</strong> tok | Weekly:{" "}
                            <strong>{u.weeklyTokens.toLocaleString()}</strong> tok
                          </div>
                          <div>
                            Cache: <strong>{u.windowCacheReadTokens.toLocaleString()}</strong> | Reqs:{" "}
                            <strong>{u.windowRequests}</strong> | Cost:{" "}
                            <strong>{u.windowCostUsd !== null ? `$${u.windowCostUsd.toFixed(4)}` : "No pricing"}</strong>
                          </div>
                          {u.rateLimitResetAt && (
                            <div style={{ color: "#38bdf8", fontSize: 10 }}>
                              API Rate-Limit: {u.rateLimitRemainingTokens?.toLocaleString() ?? "?"} tok ·{" "}
                              {formatResetCountdown(u.rateLimitResetAt, nowMs)}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}

              {rightTab === "mcp" && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 11, color: "#94a3b8" }}>
                      Shared MCP Host (loaded once for all API agents)
                    </span>
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        const { servers } = await api.syncMcp(activeSessionId);
                        setMcpServers(servers);
                        notify("Synced MCP servers.");
                      }}
                    >
                      <RefreshCw size={11} /> Sync
                    </button>
                  </div>

                  <form className="agent-card" onSubmit={handleAddMcp} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong style={{ fontSize: 12 }}>Add Stdio MCP Server</strong>
                    <input
                      placeholder="Name (e.g. filesystem)"
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      style={{ background: "#090d16", color: "#f1f5f9", border: "1px solid #25324d", borderRadius: 5, padding: 5, fontSize: 11 }}
                    />
                    <input
                      placeholder="Command (e.g. npx)"
                      value={mcpCommand}
                      onChange={(e) => setMcpCommand(e.target.value)}
                      style={{ background: "#090d16", color: "#f1f5f9", border: "1px solid #25324d", borderRadius: 5, padding: 5, fontSize: 11 }}
                    />
                    <input
                      placeholder="Args (e.g. -y @modelcontextprotocol/server-filesystem .)"
                      value={mcpArgs}
                      onChange={(e) => setMcpArgs(e.target.value)}
                      style={{ background: "#090d16", color: "#f1f5f9", border: "1px solid #25324d", borderRadius: 5, padding: 5, fontSize: 11 }}
                    />
                    <button type="submit" className="btn btn-sm btn-primary">
                      Connect MCP Server
                    </button>
                  </form>

                  {mcpServers.length === 0 ? (
                    <div style={{ fontSize: 11, color: "#64748b" }}>
                      No MCP servers configured. Add one above or place <code>.hivemind/mcp.json</code> in your
                      workspace.
                    </div>
                  ) : (
                    mcpServers.map((s) => (
                      <div key={s.name} className="agent-card">
                        <div className="agent-card-top">
                          <strong>{s.name}</strong>
                          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                            <span className={`badge ${s.connected ? "badge-shared" : "badge-cli"}`}>
                              {s.connected ? `${s.toolCount} tools` : "disconnected"}
                            </span>
                            <button
                              className="btn btn-sm"
                              onClick={async () => {
                                const { servers } = await api.removeMcp(s.name);
                                setMcpServers(servers);
                              }}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </div>
                        <div style={{ fontSize: 10, color: "#94a3b8", marginTop: 4, overflowWrap: "anywhere" }}>
                          {s.command}
                        </div>
                        {s.error && (
                          <div style={{ fontSize: 10, color: "#f43f5e", marginTop: 4, overflowWrap: "anywhere" }}>
                            {s.error}
                          </div>
                        )}
                        {s.tools.length > 0 && (
                          <div style={{ fontSize: 10, color: "#cbd5e1", marginTop: 5 }}>
                            Tools: {s.tools.map((t) => t.name).join(", ")}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </>
              )}

              {rightTab === "git" && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 11, color: "#94a3b8" }}>
                      Git Worktrees & Locks ({locks.length} active locks)
                    </span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          const name = window.prompt("Worktree name:", "parallel-task");
                          if (!name || !activeSessionId) return;
                          await api.createWorktree(activeSessionId, name);
                          await refreshWorktrees();
                          notify(`Created worktree "${name}"`);
                        }}
                      >
                        <Plus size={11} /> Worktree
                      </button>
                      <button className="btn btn-sm" onClick={() => void refreshWorktrees()}>
                        <RefreshCw size={11} />
                      </button>
                    </div>
                  </div>

                  {worktrees.length === 0 ? (
                    <div style={{ fontSize: 11, color: "#64748b" }}>
                      Select a Git repository as workspace to use isolated parallel Git Worktrees & Diff Merge.
                    </div>
                  ) : (
                    worktrees.map((wt) => (
                      <div key={wt.path} className="agent-card">
                        <div className="agent-card-top">
                          <strong>{wt.branch}</strong>
                          <span className={`badge ${wt.isMain ? "badge-shared" : "badge-cli"}`}>
                            {wt.isMain ? "main" : `${wt.changedFiles} changed`}
                          </span>
                        </div>
                        <div style={{ fontSize: 10, color: "#94a3b8", marginTop: 3, wordBreak: "break-all" }}>
                          {wt.path}
                        </div>
                        <div style={{ display: "flex", gap: 5, marginTop: 6 }}>
                          <button
                            className="btn btn-sm"
                            onClick={async () => {
                              const { diff } = await api.diffWorktree(wt.path);
                              setSelectedDiff(diff);
                            }}
                          >
                            Diff
                          </button>
                          {!wt.isMain && (
                            <>
                              <button
                                className="btn btn-sm btn-primary"
                                onClick={async () => {
                                  const res = await api.mergeWorktree(activeSessionId, wt.path, wt.branch);
                                  notify(res.output);
                                  await refreshWorktrees();
                                }}
                              >
                                Merge
                              </button>
                              <button
                                className="btn btn-sm"
                                onClick={async () => {
                                  if (
                                    !window.confirm(
                                      `Remove worktree "${wt.branch}"? Any unmerged changes in this worktree will be lost.`
                                    )
                                  ) {
                                    return;
                                  }
                                  await api.removeWorktree(activeSessionId, wt.path, wt.branch);
                                  await refreshWorktrees();
                                  notify(`Removed worktree ${wt.branch}`);
                                }}
                              >
                                <Trash2 size={11} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))
                  )}

                  {selectedDiff && (
                    <pre className="code-block" style={{ flexShrink: 0, maxHeight: "60vh", overflow: "auto" }}>
                      {selectedDiff}
                    </pre>
                  )}
                </>
              )}

              {rightTab === "context" && (
                <>
                  <div style={{ display: "flex", gap: 6 }}>
                    <select
                      value={inspectAgentId}
                      onChange={(e) => void handleInspectContext(e.target.value)}
                      style={{
                        flex: 1,
                        background: "#090d16",
                        color: "#f1f5f9",
                        border: "1px solid #25324d",
                        borderRadius: 6,
                        padding: 6,
                      }}
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.driver.toUpperCase()})
                        </option>
                      ))}
                    </select>
                    <button className="btn btn-sm" onClick={() => void handleInspectContext(inspectAgentId)}>
                      Refresh
                    </button>
                  </div>
                  <pre className="code-block" style={{ flex: 1 }}>
                    {compiledPreview || "Select an agent to inspect its compiled Role-Mapped or Delta prompt."}
                  </pre>
                </>
              )}
            </div>
          </aside>
        )}
          </>
        )}
      </div>

      {editingAgent !== null && (
        <AgentModal
          initial={editingAgent === "new" ? undefined : editingAgent}
          projectRole={editingAgent === "new" ? undefined : projectRoles[editingAgent.id]}
          onClose={() => setEditingAgent(null)}
          onSave={handleSaveAgent}
        />
      )}
    </div>
  );
};
