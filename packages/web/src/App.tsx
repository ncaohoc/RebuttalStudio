import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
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
  GitPullRequest,
  Globe,
  MessageCircle,
  MessageSquare,
  Minimize2,
  Moon,
  Paperclip,
  Plug,
  Plus,
  RefreshCw,
  Scale,
  Send,
  SlidersHorizontal,
  ShieldAlert,
  Sparkles,
  SquareTerminal,
  Square,
  Sun,
  Trash2,
  Users,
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
  EventVisibility,
  FileLockInfo,
  GitPermission,
  McpServerStatus,
  ProjectInfo,
  RoomContextInfo,
  RoomMember,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
  WorktreeInfo,
} from "@rebuttal/shared";
import { roomContextTokens } from "@rebuttal/shared";
import { api, createWsUrl } from "./api";
import { AgentModal } from "./components/AgentModal";
import { AgentRosterPage } from "./components/AgentRosterPage";
import { EventCard } from "./components/EventCard";
import { FileViewer } from "./components/FileViewer";
import { GitStatusPanel } from "./components/GitStatusPanel";
import { LiveMessage, type StreamLane } from "./components/LiveMessage";
import { Avatar } from "./components/Avatar";
import { MembersTab } from "./components/MembersTab";
import { MarkdownView } from "./components/MarkdownView";
import { PopoverMenu } from "./components/PopoverMenu";
import { ProjectSetupModal } from "./components/ProjectSetupModal";
import { RepoExplorerTab } from "./components/RepoExplorerTab";
import { UsagePanel } from "./components/UsagePanel";
import { usageColor } from "./usageFormat";

// xterm is large and only needed once the terminal is opened
const TerminalPanel = lazy(() => import("./components/TerminalPanel"));

type MainView = "cook" | "chat-chit" | "gemini" | "roster";
type RightTab = "usage" | "mcp" | "git" | "context";
const GIT_LEVELS: Array<{ level: GitPermission; label: string; hint: string }> = [
  { level: "view", label: "View only", hint: "Agents may look at Git state but not change it" },
  { level: "sync", label: "Pull & commit", hint: "Agents may fetch, pull, create or switch branches, and commit" },
  { level: "full", label: "Full", hint: "Also push and open pull requests on GitHub" },
];
const NARROW_WINDOW = "(max-width: 1180px)"; // the Inspector covers the chat below this width, see styles.css
const MIN_CONTEXT_LIMIT = 10_000;
const CONTEXT_STEP = 10_000;
const CHAT_CHIT_PROJECT_NAME = "__chat_chit__";

export const App: React.FC = () => {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>("");
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, SessionInfo[]>>({});
  const [room, setRoom] = useState<{ sessionId: string; members: RoomMember[] }>({ sessionId: "", members: [] });
  const [projectSetup, setProjectSetup] = useState<{ project: ProjectInfo; members: RoomMember[] } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [chatChitProjectId, setChatChitProjectId] = useState<string>("");
  const [chatChitSessions, setChatChitSessions] = useState<SessionInfo[]>([]);
  const [mainView, setMainView] = useState<MainView>("cook");
  const [workspaceSubTab, setWorkspaceSubTab] = useState<"chat" | "files" | "members">("chat");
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
  const [gitPermission, setGitPermission] = useState<GitPermission>("view");
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [selectedDiff, setSelectedDiff] = useState<string>("");
  const [lanes, setLanes] = useState<Record<string, StreamLane>>({});
  const [showTerminal, setShowTerminal] = useState(false);
  const [openFile, setOpenFile] = useState<AttachmentInfo | null>(null);

  const [composerText, setComposerText] = useState("");
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [visibility, setVisibility] = useState<EventVisibility>("shared");
  const [useWorktrees, setUseWorktrees] = useState(false);
  const [debateOn, setDebateOn] = useState(() => localStorage.getItem("rebuttal-debate") !== "off");
  const [debateRounds, setDebateRounds] = useState(() => {
    const saved = Number(localStorage.getItem("rebuttal-debate-rounds"));
    return saved >= 1 && saved <= 3 ? saved : 1;
  });
  const [autoSummary, setAutoSummary] = useState(() => localStorage.getItem("rebuttal-auto-summary") !== "off");
  const [chosenLimit, setChosenLimit] = useState(() => {
    const saved = Number(localStorage.getItem("rebuttal-context-limit"));
    return saved >= MIN_CONTEXT_LIMIT ? saved : 100_000;
  });
  const [roomContext, setRoomContext] = useState<RoomContextInfo | null>(null);
  const maxContextLimit = roomContext?.maxLimit ?? 100_000;
  // The choice is kept for rooms whose agents can read more
  const shownLimit = Math.min(chosenLimit, maxContextLimit);
  const contextLimit = autoSummary ? shownLimit : 0;
  useEffect(() => {
    localStorage.setItem("rebuttal-auto-summary", autoSummary ? "on" : "off");
    localStorage.setItem("rebuttal-context-limit", String(chosenLimit));
  }, [autoSummary, chosenLimit]);
  useEffect(() => {
    localStorage.setItem("rebuttal-debate", debateOn ? "on" : "off");
    localStorage.setItem("rebuttal-debate-rounds", String(debateRounds));
  }, [debateOn, debateRounds]);
  const [transport, setTransport] = useState<DispatchTransport>("auto");
  const [rightTab, setRightTab] = useState<RightTab>("usage");
  const [showRightPanel, setShowRightPanel] = useState(() => !window.matchMedia(NARROW_WINDOW).matches);
  useEffect(() => {
    const narrow = window.matchMedia(NARROW_WINDOW);
    const close = () => narrow.matches && setShowRightPanel(false);
    narrow.addEventListener("change", close);
    return () => narrow.removeEventListener("change", close);
  }, []);
  const [editingAgent, setEditingAgent] = useState<AgentConfig | "new" | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    localStorage.getItem("rebuttal-theme") === "light" ? "light" : "dark"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("rebuttal-theme", theme);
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
  activeSessionIdRef.current = activeSessionId;
  const isDesktop = Boolean(window.rebuttalDesktop?.isDesktop);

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

  const answeredSeqIds = useMemo(
    () => new Set(events.map((e) => e.metadata?.answersSeqId).filter((id) => id !== undefined)),
    [events]
  );

  const readyAgents = useMemo(
    () => agents.filter((a) => a.enabled && availabilityMap[a.id]?.available),
    [agents, availabilityMap]
  );

  // A room nobody edited yet follows the enabled agents, so it is read again when those change
  useEffect(() => {
    if (!activeSessionId) return;
    let current = true;
    api
      .getLineup("sessions", activeSessionId)
      .then(({ members }) => current && setRoom({ sessionId: activeSessionId, members }))
      .catch(console.error);
    return () => {
      current = false;
    };
  }, [activeSessionId, readyAgents]);

  const roomMembers = room.sessionId === activeSessionId ? room.members : [];
  const readyMembers = roomMembers.filter((m) => readyAgents.some((a) => a.id === m.agentId));
  const inspectedId = (readyMembers.find((m) => m.id === inspectAgentId) ?? readyMembers[0])?.id ?? "";
  // Also after a reply, because Claude Code reports its model's real size with each one
  const memberModels = readyMembers.map((m) => `${m.id}:${m.model ?? ""}`).join();
  useEffect(() => {
    if (!activeSessionId) return;
    let stale = false;
    api
      .getRoomContext(activeSessionId)
      .then(({ context }) => !stale && setRoomContext(context))
      .catch(() => {}); // the last known size stays
    return () => {
      stale = true;
    };
  }, [activeSessionId, memberModels, events.length]);
  const contextTokens = useMemo(() => roomContextTokens(events), [events]);
  // With nobody named a single agent answers, which is easy to miss while the Debate button says "on"
  const soloAnswerer =
    debateOn &&
    readyMembers.length > 1 &&
    visibility === "shared" &&
    !useWorktrees &&
    composerText.trim() &&
    !Array.from(composerText.matchAll(/@([a-zA-Z0-9_-]+)/g)).some(
      ([, name]) =>
        name.toLowerCase() === "all" ||
        readyMembers.some((m) => [m.handle, m.id].some((h) => h.toLowerCase() === name.toLowerCase()))
    )
      ? readyMembers.find((m) => m.isLead) ?? readyMembers[0]
      : undefined;
  const avatarOf = (id: string) => roomMembers.find((m) => m.id === id)?.avatar;
  const colorOf = (id: string) => (roomMembers.find((m) => m.id === id) ?? agents.find((a) => a.id === id))?.color;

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
        { policy, pending, gitPermission: gitLevel },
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
        const createdChat = await api.openProject(".rebuttal-chat-chit", CHAT_CHIT_PROJECT_NAME);
        chatProj = createdChat.project;
      }
      setChatChitProjectId(chatProj.id);

      let cookProjects = pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME);
      if (cookProjects.length === 0) {
        const createdProj = await api.openDefaultProject();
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
      setGitPermission(gitLevel);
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
                phase: "thinking" as const,
                text: "",
                startedAt: Date.now(),
              };
              const next: StreamLane =
                msg.kind === "text"
                  ? { ...cur, phase: "replying", text: cur.text + msg.chunk }
                  : msg.kind === "tool"
                  ? { ...cur, phase: "working", activity: msg.chunk }
                  : msg.kind === "thinking"
                  ? { ...cur, phase: "thinking" }
                  : cur; // stderr is diagnostics, not part of the reply
              return { ...prev, [msg.runId]: next };
            });
          } else if (msg.type === "agent_stream_done") {
            if (msg.sessionId !== curSession) return;
            setLanes((prev) => {
              const copy = { ...prev };
              if (msg.error) {
                copy[msg.runId] = {
                  runId: msg.runId,
                  agentId: msg.agentId,
                  agentName: msg.agentName,
                  phase: "replying",
                  startedAt: Date.now(),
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
  }, []);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length, Object.keys(lanes).length]);

  // Follow a reply as it grows, unless the user scrolled up to read something else
  useEffect(() => {
    const thread = threadEndRef.current?.parentElement;
    if (thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120) {
      thread.scrollTop = thread.scrollHeight;
    }
  }, [lanes]);

  // Sync Electron embedded Gemini WebView bounds (mounts full-size inside the dedicated Gemini Web view!)
  useEffect(() => {
    if (!isDesktop || !window.rebuttalDesktop) return;
    const updateBounds = () => {
      if (mainView !== "gemini" || editingAgent !== null || projectSetup !== null || !geminiHostRef.current) {
        window.rebuttalDesktop?.setGeminiBounds(null);
        return;
      }
      const rect = geminiHostRef.current.getBoundingClientRect();
      window.rebuttalDesktop?.setGeminiBounds({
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
      window.rebuttalDesktop?.setGeminiBounds(null);
    };
  }, [isDesktop, mainView, editingAgent, projectSetup]);

  const handleSend = async () => {
    if ((!composerText.trim() && attachments.length === 0) || !activeSessionId) return;
    if (readyMembers.length === 0) {
      notify(
        readyAgents.length === 0
          ? "No agent is ready. Install a CLI or add an API key in the Roster first."
          : "Nobody in this room can answer. Add an agent in the Members tab."
      );
      return;
    }
    const text = composerText.trim() || "Please inspect the attached file(s)/folder(s).";
    try {
      await api.sendMessage({
        sessionId: activeSessionId,
        content: text,
        visibility,
        useWorktrees,
        debateRounds: debateOn ? debateRounds : 0,
        contextLimit,
        transport,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
      setComposerText("");
      setAttachments([]);
    } catch (err: unknown) {
      notify(`Send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleAnswer = async (asked: CanonicalEvent, content: string) => {
    try {
      await api.sendMessage({
        sessionId: asked.sessionId,
        content,
        visibility: asked.visibility,
        targetAgentIds: [asked.actorId],
        contextLimit,
        transport,
        answersSeqId: asked.seqId,
      });
    } catch (err: unknown) {
      notify(`Answer not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleComposerDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    let resolved: AttachmentInfo[] = [];
    if (window.rebuttalDesktop?.resolveDroppedFiles) {
      resolved = await window.rebuttalDesktop.resolveDroppedFiles(files);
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
      notify("Drag-and-drop requires RebuttalStudio Desktop (Electron) or use the File/Folder buttons.");
    }
  };

  const handlePickAttachments = async (mode: "file" | "folder") => {
    if (window.rebuttalDesktop?.pickAttachments) {
      const picked = await window.rebuttalDesktop.pickAttachments(mode);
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

  const handleSaveAgent = async (agent: AgentConfig) => {
    const res = await api.upsertAgent(agent);
    setAgents((prev) => {
      const exists = prev.some((a) => a.id === res.agent.id);
      return exists ? prev.map((a) => (a.id === res.agent.id ? res.agent : a)) : [...prev, res.agent];
    });
    setAvailabilityMap((prev) => ({ ...prev, [res.agent.id]: res.availability }));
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
    if (window.rebuttalDesktop?.pickFolder) {
      picked = await window.rebuttalDesktop.pickFolder();
    } else {
      picked = window.prompt("Enter project folder path:", activeProject?.path ?? ".");
    }
    if (!picked?.trim()) return;
    let project: ProjectInfo;
    try {
      ({ project } = await api.openProject(picked.trim()));
    } catch (err) {
      notify(`Project not opened: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const { projects: pList } = await api.listProjects();
    setProjects(pList.filter((p) => p.name !== CHAT_CHIT_PROJECT_NAME));
    const [{ members, custom }, { sessions: existing }] = await Promise.all([
      api.getLineup("projects", project.id),
      api.listSessions(project.id),
    ]);
    if (!custom && existing.length === 0) {
      setProjectSetup({ project, members }); // continues in handleProjectSetup
      return;
    }
    await handleSelectProject(project);
    notify(`Opened project: ${project.name}`);
  };

  const handleProjectSetup = async (project: ProjectInfo, members: RoomMember[]) => {
    try {
      await api.saveLineup("projects", project.id, members);
      await handleSelectProject(project); // creates the first room, with these members
      setProjectSetup(null);
    } catch (err: unknown) {
      notify(`Project not set up: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    const target = projects.find((p) => p.id === projectId);
    if (
      !window.confirm(
        `Remove project "${target?.name ?? projectId}" from RebuttalStudio?\nAll conversation threads in this project will be deleted (files on disk are untouched).`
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

  const handleCompact = async () => {
    if (!activeSessionId) return;
    try {
      await api.compactSession(activeSessionId);
      notify("Summarized the conversation. Agents continue from the summary.");
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendContextToGemini = async () => {
    if (!activeSessionId) return;
    const { brief } = await api.buildGeminiBrief(activeSessionId, composerText.trim() || undefined);
    setGeminiBrief(brief);
    setMainView("gemini");
    if (window.rebuttalDesktop?.pasteToGemini) {
      await window.rebuttalDesktop.pasteToGemini(brief);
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
            <img src="/logo.png" alt="RebuttalStudio" width={26} height={26} />
            <span>RebuttalStudio</span>
          </div>
          <div className="driver-toggle">
            <button
              type="button"
              className={mainView === "cook" ? "active-cli" : ""}
             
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
             
              onClick={() => void handleSwitchToChatChit()}
              title="Chat-Chit — Standalone multi-agent conversations outside coding projects"
            >
              <MessageCircle size={12} /> Chat-Chit
            </button>
            <button
              type="button"
              className={mainView === "gemini" ? "active-mcp" : ""}
             
              onClick={() => setMainView("gemini")}
              title="Gemini Web — Dedicated full-view embedded gemini.google.com (0 token cost)"
            >
              <Globe size={12} /> Gemini Web
            </button>
            <button
              type="button"
              className={mainView === "roster" ? "active-mcp" : ""}
             
              onClick={() => setMainView("roster")}
              title="Agent Roster — Global setup for CLIs, MCP agents, API keys, and quotas"
            >
              <Bot size={12} /> Roster ({readyAgents.length}/{agents.length})
            </button>
          </div>
        </div>

        {/* Live Usage Strip — lowest % left of the plan limits */}
        <div className="usage-strip">
          {readyAgents.map((a) => {
            const u = usageByAgent[a.id];
            const used = u?.usedPercent;
            return (
              <div
                key={a.id}
                className="usage-chip"
                title={`${a.name}${u?.planLabel ? ` [${u.planLabel}]` : ""}: ${u?.windowTotalTokens?.toLocaleString() ?? 0} tok (${u?.windowHours ?? 5}h)`}
              >
                <span className="agent-dot" style={{ background: a.color }} />
                <span>@{a.handle}</span>
                {(used !== undefined || Boolean(u?.windowTotalTokens)) && (
                  <strong style={{ color: usageColor(used) }}>
                    {used !== undefined ? `${Math.max(0, 100 - used)}% left` : `${u?.windowTotalTokens?.toLocaleString()} tok`}
                  </strong>
                )}
              </div>
            );
          })}
          {readyAgents.length === 0 && (
            <span style={{ fontSize: 11, color: "var(--text-2)" }}>No active agents — install a CLI or configure an API key</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn btn-ghost"
            aria-label="Toggle light or dark theme"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          >
            {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
          </button>
          {(mainView === "cook" || mainView === "chat-chit") && (
            <button
              className={`btn ${showRightPanel ? "btn-active" : "btn-ghost"}`}
              aria-pressed={showRightPanel}
              onClick={() => setShowRightPanel((v) => !v)}
              title="Toggle right inspector panel (Usage, MCP, Git, Context)"
            >
              <Activity size={13} />
              <span>Inspector</span>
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
                    onClick={() => window.rebuttalDesktop?.reloadGemini()}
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
                      Run <strong>RebuttalStudio Desktop</strong> to embed <code>gemini.google.com</code> directly here.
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
                    <span>Conversations</span>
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
                      <span>Projects</span>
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
                    <div key={p.id}>
                      <div
                        className="session-item"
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
                        <div className="row-actions">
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
                        <div className="session-list">
                          {projSessions.map((s) => (
                            <div
                              key={s.id}
                              className={`session-item ${s.id === activeSessionId ? "active" : ""}`}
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

              <details className="sidebar-section disclosure">
                <summary>Skills ({skills.length})</summary>
                {skills.length === 0 ? (
                  <div className="muted">
                    Place <code>SKILL.md</code> in <code>.rebuttal/skills</code> or <code>~/.claude/skills</code>
                  </div>
                ) : (
                  skills.map((s) => (
                    <div key={s.name} className="skill-item" title={s.description}>
                      <strong>{s.name}</strong>
                      <div className="muted">{s.description}</div>
                    </div>
                  ))
                )}
              </details>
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

                <button
                  type="button"
                  className={`btn btn-sm ${showTerminal ? "btn-active" : "btn-ghost"}`}
                  style={{ marginLeft: "auto" }}
                  aria-pressed={showTerminal}
                  onClick={() => setShowTerminal((v) => !v)}
                  title="Run your own commands in this project's folder"
                >
                  <SquareTerminal size={13} /> Terminal
                </button>
                <div className="driver-toggle">
                  <button
                    type="button"
                    className={workspaceSubTab === "chat" || (mainView !== "cook" && workspaceSubTab === "files") ? "active-cli" : ""}
                    onClick={() => setWorkspaceSubTab("chat")}
                    title="Shared Blackboard chat for this session"
                  >
                    <MessageSquare size={11} /> Chat
                  </button>
                  {mainView === "cook" && (
                    <button
                      type="button"
                      className={workspaceSubTab === "files" ? "active-cli" : ""}
                      onClick={() => setWorkspaceSubTab("files")}
                      title="Browse project repository files and inspect code"
                    >
                      <FolderOpen size={11} /> Files
                    </button>
                  )}
                  <button
                    type="button"
                    className={workspaceSubTab === "members" ? "active-mcp" : ""}
                    onClick={() => setWorkspaceSubTab("members")}
                    title="Who is in this room: agents, models, effort and roles"
                  >
                    <Users size={11} /> Members ({roomMembers.length})
                  </button>
                </div>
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
              ) : workspaceSubTab === "members" && activeSession ? (
                <MembersTab
                  sessionId={activeSession.id}
                  projectId={activeSession.projectId ?? ""}
                  agents={agents}
                  readyAgents={readyAgents}
                  onRoomSaved={(members) => setRoom({ sessionId: activeSession.id, members })}
                  notify={notify}
                />
              ) : (
                <>
          <div className="thread-scroll">
            {events.length === 0 && (
              <div style={{ textAlign: "center", marginTop: 48, color: "var(--text-2)" }}>
                <img src="/logo.png" alt="" width={56} height={56} style={{ marginBottom: 10 }} />
                <h3 style={{ margin: "0 0 6px", color: "var(--text-0)" }}>RebuttalStudio Shared Blackboard</h3>
                <p style={{ margin: 0, fontSize: 12 }}>
                  {readyMembers.length === 0
                    ? "Nobody is in this room yet. Add agents in the Members tab."
                    : `In this room: ${readyMembers.map((m) => `${m.name} (@${m.handle})`).join(", ")}. ` +
                      (readyMembers.some((m) => m.isLead)
                        ? "Name one to ask it directly, or just write and the lead splits the work."
                        : "Name one to ask it directly.")}
                </p>
              </div>
            )}

            {events.map((ev, i) => (
              <EventCard
                key={ev.seqId}
                event={ev}
                agentColor={colorOf(ev.actorId)}
                avatar={avatarOf(ev.actorId)}
                continued={
                  events[i - 1]?.actorId === ev.actorId &&
                  events[i - 1].type === ev.type &&
                  events[i - 1].visibility === ev.visibility
                }
                onToggleVisibility={() =>
                  void api.setEventVisibility(ev.seqId, ev.visibility === "private" ? "shared" : "private")
                }
                onOpenFile={setOpenFile}
                answered={answeredSeqIds.has(ev.seqId)}
                onAnswer={(content) => handleAnswer(ev, content)}
              />
            ))}

            {Object.values(lanes).map((lane) => (
              <LiveMessage
                key={lane.runId}
                lane={lane}
                agentColor={colorOf(lane.agentId)}
                avatar={avatarOf(lane.agentId)}
                waitingForApproval={pendingApprovals.some(
                  (p) => p.agentId === lane.agentId && p.sessionId === activeSessionId
                )}
                onDismiss={() =>
                  setLanes((prev) => {
                    const copy = { ...prev };
                    delete copy[lane.runId];
                    return copy;
                  })
                }
              />
            ))}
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
                    <ShieldAlert size={13} color="var(--amber)" style={{ verticalAlign: "middle", marginRight: 6 }} />
                    <strong>{req.agentName}</strong> wants to run <code>{req.toolName}</code>{" "}
                    <span style={{ color: "var(--text-2)" }}>{JSON.stringify(req.args).slice(0, 120)}</span>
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
                {readyMembers.map((a) => (
                  <button
                    key={a.id}
                    className="btn btn-sm btn-ghost"
                    onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${a.handle} `)}
                    title={`${a.name}${a.role ? ` (${a.role})` : ""}: insert @${a.handle} to ask it directly`}
                  >
                    <Avatar name={a.name} color={a.color} avatar={a.avatar} />
                    {a.handle}
                  </button>
                ))}
                {readyMembers.length > 1 && (
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@all `)}
                    title={debateOn ? "Have everyone in this room debate your message" : "Ask everyone in this room in parallel"}
                  >
                    Everyone
                  </button>
                )}
              </div>
              {contextTokens > 0 && (
                <span
                  className="context-meter"
                  title={
                    contextLimit
                      ? "Estimated size of this conversation, which every agent reads. At 100% an agent summarizes it and all agents continue from the summary. Change the limit under More."
                      : "Estimated size of this conversation, which every agent reads. Set a limit under More to have it summarized."
                  }
                >
                  {contextLimit ? (
                    <>
                      Context{" "}
                      <strong style={{ color: usageColor((contextTokens / contextLimit) * 100) }}>
                        {Math.round((contextTokens / contextLimit) * 100)}%
                      </strong>{" "}
                      of {contextLimit / 1000}k
                    </>
                  ) : (
                    <>Context {contextTokens.toLocaleString()} tok</>
                  )}
                </span>
              )}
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

            {soloAnswerer && (
              <div className="composer-hint">
                Only @{soloAnswerer.handle} will answer, because nobody is named.
                <button
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setComposerText((t) => `@all ${t}`);
                    textareaRef.current?.focus();
                  }}
                >
                  <Scale size={13} /> Debate with @all
                </button>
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
                          className="file-chip"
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
                  placeholder="Message this room, or name who should answer with @"
                />

                <div className="composer-tools">
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => void handlePickAttachments("file")}
                    title="Attach files"
                    aria-label="Attach files"
                  >
                    <Paperclip size={14} />
                  </button>
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => void handlePickAttachments("folder")}
                    title="Attach folders"
                    aria-label="Attach folders"
                  >
                    <FolderPlus size={14} />
                  </button>
                  <button
                    className={`btn btn-sm ${visibility === "private" ? "btn-active" : "btn-ghost"}`}
                    aria-pressed={visibility === "private"}
                    onClick={() => setVisibility((v) => (v === "shared" ? "private" : "shared"))}
                    title="Shared: visible to all agents. Private: only the target agent sees it"
                  >
                    {visibility === "private" ? <EyeOff size={13} /> : <Eye size={13} />}
                    {visibility === "private" ? "Private" : "Shared"}
                  </button>
                  {readyMembers.length > 1 && (
                    <button
                      className={`btn btn-sm ${debateOn ? "btn-active" : "btn-ghost"}`}
                      aria-pressed={debateOn}
                      onClick={() => setDebateOn((v) => !v)}
                      title={
                        debateOn
                          ? "On: when you call two or more agents, they debate and then conclude, without changing files. Skipped for private messages, [scopes] and Worktrees on."
                          : "Off: agents called together answer in parallel, without replying to each other"
                      }
                    >
                      <Scale size={13} /> Debate {debateOn ? "on" : "off"}
                    </button>
                  )}
                  <button
                    className={`btn btn-sm ${useWorktrees ? "btn-active" : "btn-ghost"}`}
                    aria-pressed={useWorktrees}
                    onClick={() => setUseWorktrees((v) => !v)}
                    title={
                      useWorktrees
                        ? "On: every agent in a parallel turn works in its own Git worktree"
                        : "Auto: CLI agents get their own Git worktree only when several may edit files at once"
                    }
                  >
                    <GitBranch size={13} /> Worktrees {useWorktrees ? "on" : "auto"}
                  </button>
                  <button
                    className={`btn btn-sm ${approvalPolicy === "auto" ? "btn-warn" : "btn-ghost"}`}
                    onClick={async () => {
                      const next: ApprovalPolicy = approvalPolicy === "ask" ? "auto" : "ask";
                      await api.setApprovalPolicy(next);
                      setApprovalPolicy(next);
                    }}
                    title={
                      approvalPolicy === "ask"
                        ? "API agents ask before they write files or run commands. Claude, Antigravity and Codex CLIs can read but not edit."
                        : "Agents may edit files without asking. API agents may also run commands and MCP tools."
                    }
                  >
                    <ShieldAlert size={13} /> {approvalPolicy === "ask" ? "Ask first" : "Auto-approve"}
                  </button>
                  <PopoverMenu
                    title="What CLI agents may do with Git without asking"
                    active={gitPermission !== "view"}
                    label={
                      <>
                        <GitPullRequest size={13} /> Git: {GIT_LEVELS.find((g) => g.level === gitPermission)?.label}
                      </>
                    }
                  >
                    <div className="popover-label">Agents may use Git to</div>
                    <div className="driver-toggle">
                      {GIT_LEVELS.map(({ level, label, hint }) => (
                        <button
                          key={level}
                          type="button"
                          className={gitPermission === level ? "active-cli" : ""}
                          aria-pressed={gitPermission === level}
                          title={hint}
                          onClick={async () => {
                            await api.setGitPermission(level);
                            setGitPermission(level);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <p className="muted git-permission-note">
                      {GIT_LEVELS.find((g) => g.level === gitPermission)?.hint}. Works with Claude Code, and with
                      Antigravity when Auto-approve is on. Force pushes and merging pull requests are never included.
                    </p>
                  </PopoverMenu>
                  <PopoverMenu
                    title="Debate rounds, context limit, transport and Gemini Web"
                    label={
                      <>
                        <SlidersHorizontal size={13} />
                        {transport === "auto" ? "More" : `Via ${transport.toUpperCase()}`}
                      </>
                    }
                  >
                    <div className="popover-label">Debate rebuttal rounds</div>
                    <div className="driver-toggle">
                      {[1, 2, 3].map((n) => (
                        <button
                          key={n}
                          type="button"
                          className={debateRounds === n ? "active-cli" : ""}
                          aria-pressed={debateRounds === n}
                          onClick={() => setDebateRounds(n)}
                          title={`Each agent speaks ${n + 1} times, then one concludes`}
                        >
                          {n}
                        </button>
                      ))}
                    </div>
                    <label className="context-limit-toggle">
                      <input type="checkbox" checked={autoSummary} onChange={(e) => setAutoSummary(e.target.checked)} />
                      Summarize a long conversation
                    </label>
                    <div className="context-limit">
                      <input
                        type="range"
                        aria-label="Context limit in tokens"
                        aria-valuetext={`${shownLimit / 1000}k tokens`}
                        min={MIN_CONTEXT_LIMIT}
                        max={maxContextLimit}
                        step={CONTEXT_STEP}
                        value={shownLimit}
                        disabled={!autoSummary}
                        onChange={(e) => setChosenLimit(Number(e.target.value))}
                      />
                      <strong>{shownLimit / 1000}k</strong>
                    </div>
                    {roomContext && (
                      <p className="context-limit-note">
                        Up to {maxContextLimit / 1000}k here: @{roomContext.handle} reads the least, about{" "}
                        {Math.round(roomContext.window / 1000)}k tokens, and 20% is kept for its own instructions and files.
                      </p>
                    )}
                    <div className="popover-label">Run agents via</div>
                    <div className="driver-toggle">
                      {(["auto", "cli", "mcp"] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          className={transport === t ? "active-cli" : ""}
                          aria-pressed={transport === t}
                          onClick={() => setTransport(t)}
                          title={
                            t === "auto"
                              ? "Use each agent's own selected CLI/MCP/API mode"
                              : `Force this turn through ${t.toUpperCase()}`
                          }
                        >
                          {t === "auto" ? "Auto" : t.toUpperCase()}
                        </button>
                      ))}
                    </div>
                    <button
                      className="btn btn-ghost"
                      onClick={handleCompact}
                      title="Have an agent summarize this conversation now. Agents then continue from the summary, with fewer tokens"
                    >
                      <Minimize2 size={13} /> Summarize now
                    </button>
                    <button
                      className="btn btn-ghost"
                      onClick={handleSendContextToGemini}
                      title="Copy the current Shared Context brief and open Gemini Web"
                    >
                      <Sparkles size={13} /> Send context to Gemini Web
                    </button>
                  </PopoverMenu>

                  <div className="composer-submit">
                    {(Object.values(lanes).some((l) => !l.error) ||
                      Object.values(agentStates).some((s) => s.status === "working")) && (
                      <button
                        className="btn btn-danger"
                        onClick={() => void handleStopRuns()}
                        title="Stop all currently running agents"
                      >
                        <Square size={12} /> Stop
                      </button>
                    )}
                    <button
                      className="btn btn-primary"
                      onClick={handleSend}
                      disabled={!composerText.trim() && attachments.length === 0}
                      title="Send message (Enter to send, Shift+Enter for newline)"
                    >
                      <Send size={13} /> Send
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
                </>
              )}
              {showTerminal && activeSession && (
                <Suspense fallback={null}>
                  <TerminalPanel
                    key={activeSession.workspacePath}
                    sessionId={activeSession.id}
                    folder={activeSession.workspacePath}
                    theme={theme}
                    onClose={() => setShowTerminal(false)}
                  />
                </Suspense>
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
                    <Plug size={12} /> MCP{mcpServers.some((s) => s.connected) && ` (${mcpServers.filter((s) => s.connected).length})`}
                  </button>
                  <button
                    className={`panel-tab ${rightTab === "git" ? "active" : ""}`}
                    onClick={() => {
                      setRightTab("git");
                      void refreshWorktrees();
                    }}
                    title="Branch status, pull requests and parallel worktrees"
                  >
                    <GitBranch size={12} /> Git{worktrees.length > 0 && ` (${worktrees.length})`}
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
                <Code2 size={12} /> Context
              </button>
            </div>

            <div className="panel-body">
              {rightTab === "usage" && (
                <UsagePanel
                  summaries={usageSummaries}
                  nowMs={nowMs}
                  onRefresh={async () => {
                    const { summaries } = await api.getUsage(activeSessionId, true);
                    setUsageSummaries(summaries);
                    notify("Refreshed live quota & usage.");
                  }}
                />
              )}

              {rightTab === "mcp" && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 11, color: "var(--text-2)" }}>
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
                      className="input"
                    />
                    <input
                      placeholder="Command (e.g. npx)"
                      value={mcpCommand}
                      onChange={(e) => setMcpCommand(e.target.value)}
                      className="input"
                    />
                    <input
                      placeholder="Args (e.g. -y @modelcontextprotocol/server-filesystem .)"
                      value={mcpArgs}
                      onChange={(e) => setMcpArgs(e.target.value)}
                      className="input"
                    />
                    <button type="submit" className="btn btn-sm btn-primary">
                      Connect MCP Server
                    </button>
                  </form>

                  {mcpServers.length === 0 ? (
                    <div style={{ fontSize: 11, color: "var(--text-2)" }}>
                      No MCP servers configured. Add one above or place <code>.rebuttal/mcp.json</code> in your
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
                        <div style={{ fontSize: 10, color: "var(--text-2)", marginTop: 4, overflowWrap: "anywhere" }}>
                          {s.command}
                        </div>
                        {s.error && (
                          <div style={{ fontSize: 10, color: "var(--rose)", marginTop: 4, overflowWrap: "anywhere" }}>
                            {s.error}
                          </div>
                        )}
                        {s.tools.length > 0 && (
                          <div style={{ fontSize: 10, color: "var(--text-1)", marginTop: 5 }}>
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
                  <GitStatusPanel
                    key={activeSessionId}
                    sessionId={activeSessionId}
                    agentsWorking={Object.values(agentStates).some((s) => s.status === "working")}
                    nowMs={nowMs}
                  />
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 11, color: "var(--text-2)" }}>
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
                    <div style={{ fontSize: 11, color: "var(--text-2)" }}>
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
                        <div style={{ fontSize: 10, color: "var(--text-2)", marginTop: 3, wordBreak: "break-all" }}>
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
                      value={inspectedId}
                      onChange={(e) => void handleInspectContext(e.target.value)}
                      className="input"
                    >
                      {readyMembers.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} (@{m.handle})
                        </option>
                      ))}
                    </select>
                    <button className="btn btn-sm" onClick={() => void handleInspectContext(inspectedId)}>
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

      {openFile && (
        <FileViewer file={openFile} sessionId={activeSessionId} onClose={() => setOpenFile(null)} />
      )}

      {projectSetup && (
        <ProjectSetupModal
          project={projectSetup.project}
          initialMembers={projectSetup.members}
          agents={agents}
          readyAgents={readyAgents}
          onDone={(members) => handleProjectSetup(projectSetup.project, members)}
        />
      )}

      {editingAgent !== null && (
        <AgentModal
          initial={editingAgent === "new" ? undefined : editingAgent}
          onClose={() => setEditingAgent(null)}
          onSave={handleSaveAgent}
        />
      )}
    </div>
  );
};
