import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Code2,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  Lock,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Sparkles,
  Wrench,
} from "lucide-react";
import type {
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  CanonicalEvent,
  EventVisibility,
  FileLockInfo,
  ServerWsMessage,
  SessionInfo,
  SkillSummary,
} from "@hivemind/shared";
import { api, createWsUrl } from "./api";
import { AgentModal } from "./components/AgentModal";

interface StreamLane {
  runId: string;
  agentId: string;
  agentName: string;
  text: string;
  error?: string;
}

type RightTab = "gemini" | "usage" | "context" | "locks";

export const App: React.FC = () => {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [events, setEvents] = useState<CanonicalEvent[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentStates, setAgentStates] = useState<Record<string, AgentRuntimeState>>({});
  const [usageSummaries, setUsageSummaries] = useState<AgentUsageSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [locks, setLocks] = useState<FileLockInfo[]>([]);
  const [lanes, setLanes] = useState<Record<string, StreamLane>>({});

  const [composerText, setComposerText] = useState("");
  const [visibility, setVisibility] = useState<EventVisibility>("shared");
  const [rightTab, setRightTab] = useState<RightTab>("gemini");
  const [showRightPanel, setShowRightPanel] = useState(true);
  const [editingAgent, setEditingAgent] = useState<AgentConfig | "new" | null>(null);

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
  const isDesktop = Boolean(window.hivemindDesktop?.isDesktop);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const notify = (msg: string) => {
    setStatusToast(msg);
    setTimeout(() => setStatusToast((prev) => (prev === msg ? null : prev)), 3200);
  };

  // Bootstrap sessions, agents, usage, skills, locks
  useEffect(() => {
    (async () => {
      const [{ sessions: sList }, { agents: aList, states }, { locks: lList }] = await Promise.all([
        api.listSessions(),
        api.listAgents(),
        api.listLocks(),
      ]);

      let currentId = sList[0]?.id ?? "";
      if (!currentId) {
        const created = await api.createSession("Main Hive Session", ".");
        setSessions([created.session]);
        currentId = created.session.id;
      } else {
        setSessions(sList);
      }

      setActiveSessionId(currentId);
      setAgents(aList);
      if (aList[0]) setInspectAgentId(aList[0].id);
      const stateMap: Record<string, AgentRuntimeState> = {};
      for (const st of states) stateMap[st.agentId] = st;
      setAgentStates(stateMap);
      setLocks(lList);
    })().catch((err) => console.error("Bootstrap error:", err));
  }, []);

  // Load session-scoped data
  useEffect(() => {
    if (!activeSessionId) return;
    (async () => {
      const [{ events: evs }, { summaries }, { skills: sks }] = await Promise.all([
        api.listEvents(activeSessionId),
        api.getUsage(activeSessionId),
        api.listSkills(activeSessionId),
      ]);
      setEvents(evs);
      setUsageSummaries(summaries);
      setSkills(sks);
    })().catch(console.error);
  }, [activeSessionId]);

  // WebSocket live updates
  useEffect(() => {
    const ws = new WebSocket(createWsUrl());
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as ServerWsMessage;
        if (msg.type === "event_created") {
          setEvents((prev) =>
            msg.event.sessionId === activeSessionId
              ? [...prev.filter((e) => e.seqId !== msg.event.seqId), msg.event]
              : prev
          );
        } else if (msg.type === "event_updated") {
          setEvents((prev) => prev.map((e) => (e.seqId === msg.event.seqId ? msg.event : e)));
        } else if (msg.type === "agent_state") {
          setAgentStates((prev) => ({ ...prev, [msg.state.agentId]: msg.state }));
        } else if (msg.type === "agent_stream_chunk") {
          if (msg.sessionId !== activeSessionId) return;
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
          setLanes((prev) => {
            const copy = { ...prev };
            if (msg.error) {
              copy[msg.runId] = {
                runId: msg.runId,
                agentId: msg.agentId,
                agentName: agents.find((a) => a.id === msg.agentId)?.name ?? msg.agentId,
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
        }
      } catch {
        // ignore malformed frame
      }
    };
    return () => ws.close();
  }, [activeSessionId, agents]);

  // Auto-scroll thread
  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length, Object.keys(lanes).length]);

  // Sync Electron embedded Gemini WebView bounds with the right panel host box
  useEffect(() => {
    if (!isDesktop || !window.hivemindDesktop) return;
    const updateBounds = () => {
      if (!showRightPanel || rightTab !== "gemini" || editingAgent !== null || !geminiHostRef.current) {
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
  }, [isDesktop, showRightPanel, rightTab, editingAgent]);

  const handleSend = async () => {
    if (!composerText.trim() || !activeSessionId) return;
    const text = composerText.trim();
    setComposerText("");
    await api.sendMessage({ sessionId: activeSessionId, content: text, visibility });
  };

  const handleNewSession = async () => {
    const wsPath = activeSession?.workspacePath ?? ".";
    const { session } = await api.createSession(`Hive ${sessions.length + 1}`, wsPath);
    setSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
    setEvents([]);
  };

  const handleChangeWorkspace = async () => {
    if (!activeSession) return;
    let nextPath: string | null = null;
    if (window.hivemindDesktop?.pickFolder) {
      nextPath = await window.hivemindDesktop.pickFolder();
    } else {
      nextPath = window.prompt("Workspace directory path:", activeSession.workspacePath);
    }
    if (nextPath && nextPath.trim()) {
      const { session } = await api.updateWorkspace(activeSession.id, nextPath.trim());
      setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
      const { skills: sks } = await api.listSkills(session.id);
      setSkills(sks);
      notify(`Workspace updated: ${session.workspacePath}`);
    }
  };

  const handleSendContextToGemini = async () => {
    if (!activeSessionId) return;
    const { brief } = await api.buildGeminiBrief(activeSessionId, composerText.trim() || undefined);
    setGeminiBrief(brief);
    setShowRightPanel(true);
    setRightTab("gemini");
    if (window.hivemindDesktop?.pasteToGemini) {
      await window.hivemindDesktop.pasteToGemini(brief);
      notify("Copied Shared Context brief — press Ctrl+V in Gemini Web panel!");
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
        ? "Saved Gemini Web reply privately (0 tokens leaked to other agents)."
        : "Shared Gemini Web reply into Blackboard context!"
    );
  };

  const handleToggleAgent = async (agent: AgentConfig) => {
    const updated = { ...agent, enabled: !agent.enabled };
    await api.upsertAgent(updated);
    setAgents((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  };

  const handleSaveAgent = async (agent: AgentConfig) => {
    await api.upsertAgent(agent);
    setAgents((prev) => {
      const exists = prev.some((a) => a.id === agent.id);
      return exists ? prev.map((a) => (a.id === agent.id ? agent : a)) : [...prev, agent];
    });
    const { summaries } = await api.getUsage(activeSessionId);
    setUsageSummaries(summaries);
  };

  const handleInspectContext = async (agentId: string) => {
    setInspectAgentId(agentId);
    if (!activeSessionId || !agentId) return;
    const res = await api.previewContext(activeSessionId, agentId);
    setCompiledPreview(JSON.stringify(res, null, 2));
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
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div className="brand">
            <img src="/logo.svg" alt="HiveMindStudio" width={24} height={24} />
            <span>HiveMindStudio</span>
          </div>
          <button className="workspace-pill" onClick={handleChangeWorkspace} title="Change workspace folder">
            <FolderOpen size={13} color="#38bdf8" />
            <span>{activeSession?.workspacePath ?? "."}</span>
          </button>
        </div>

        {/* Live Usage % Remaining Strip */}
        <div className="usage-strip">
          {agents
            .filter((a) => a.enabled)
            .map((a) => {
              const u = usageByAgent[a.id];
              const pct = u?.remainingPercent;
              const pctColor =
                pct === undefined ? "#94a3b8" : pct > 40 ? "#10b981" : pct > 15 ? "#f59e0b" : "#f43f5e";
              return (
                <div
                  key={a.id}
                  className="usage-chip"
                  title={`${a.name}: ${u?.windowTotalTokens?.toLocaleString() ?? 0} tokens in ${u?.windowHours ?? 5}h window`}
                >
                  <span className="agent-dot" style={{ background: a.color }} />
                  <span>@{a.handle}</span>
                  <strong style={{ color: pctColor }}>
                    {pct !== undefined ? `${pct}% left` : `${(u?.windowTotalTokens ?? 0).toLocaleString()} tok`}
                  </strong>
                </div>
              );
            })}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn btn-cyan"
            onClick={() => {
              setShowRightPanel((v) => !v);
              setRightTab("gemini");
            }}
          >
            <Globe size={13} />
            <span>{showRightPanel ? "Hide Panel" : "Gemini Web"}</span>
          </button>
        </div>
      </header>

      {statusToast && (
        <div
          style={{
            background: "rgba(56, 189, 248, 0.14)",
            borderBottom: "1px solid rgba(56, 189, 248, 0.35)",
            padding: "5px 16px",
            fontSize: 12,
            color: "#bae6fd",
          }}
        >
          {statusToast}
        </div>
      )}

      <div className="studio-body">
        {/* Left Sidebar */}
        <aside className="sidebar">
          <div className="sidebar-section">
            <div className="section-header">
              <span>Sessions</span>
              <button className="btn btn-sm" onClick={handleNewSession}>
                <Plus size={11} /> New
              </button>
            </div>
            {sessions.map((s) => (
              <div
                key={s.id}
                className={`session-item ${s.id === activeSessionId ? "active" : ""}`}
                onClick={() => setActiveSessionId(s.id)}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {s.title}
                </span>
              </div>
            ))}
          </div>

          <div className="sidebar-section">
            <div className="section-header">
              <span>Agent Roster</span>
              <button className="btn btn-sm" onClick={() => setEditingAgent("new")}>
                <Plus size={11} /> Add
              </button>
            </div>
            {agents.map((agent) => {
              const st = agentStates[agent.id];
              const u = usageByAgent[agent.id];
              const pct = u?.remainingPercent;
              return (
                <div key={agent.id} className="agent-card" style={{ opacity: agent.enabled ? 1 : 0.55 }}>
                  <div className="agent-card-top">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span
                        className={`agent-dot ${st?.status === "working" ? "working" : ""}`}
                        style={{ background: agent.color, color: agent.color }}
                      />
                      <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {agent.name}
                      </strong>
                      <span className={`badge ${agent.driver === "cli" ? "badge-cli" : "badge-api"}`}>
                        {agent.driver}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={agent.enabled}
                        onChange={() => handleToggleAgent(agent)}
                        title="Enable / Disable agent"
                      />
                      <button
                        className="btn btn-sm"
                        style={{ padding: "2px 4px" }}
                        onClick={() => setEditingAgent(agent)}
                        title="Configure agent & quota"
                      >
                        <Settings size={11} />
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 4, display: "flex", justifyContent: "space-between" }}>
                    <span>@{agent.handle}</span>
                    <span>
                      {st?.status === "working"
                        ? "Working..."
                        : pct !== undefined
                        ? `${pct}% remaining`
                        : `${(u?.windowTotalTokens ?? 0).toLocaleString()} tok`}
                    </span>
                  </div>
                  {pct !== undefined && (
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{
                          width: `${pct}%`,
                          background: pct > 40 ? "#10b981" : pct > 15 ? "#f59e0b" : "#f43f5e",
                        }}
                      />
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
              <div style={{ fontSize: 11, color: "#64748b" }}>
                Place SKILL.md folders in <code>.hivemind/skills</code> or <code>~/.claude/skills</code>
              </div>
            ) : (
              skills.slice(0, 12).map((s) => (
                <div key={s.name} style={{ fontSize: 11, marginBottom: 6 }}>
                  <div style={{ color: "#e2e8f0", fontWeight: 600 }}>{s.name}</div>
                  <div style={{ color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {s.description}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Center Blackboard Thread */}
        <main className="main-column">
          <div className="thread-scroll">
            {events.length === 0 && (
              <div style={{ textAlign: "center", marginTop: 48, color: "#94a3b8" }}>
                <img src="/logo.svg" alt="" width={44} height={44} style={{ marginBottom: 10 }} />
                <h3 style={{ margin: "0 0 6px", color: "#f1f5f9" }}>HiveMindStudio Shared Blackboard</h3>
                <p style={{ margin: 0, fontSize: 12 }}>
                  Tag <code>@agy</code>, <code>@claude</code>, <code>@codex</code>, <code>@gemini</code>, <code>@qwen</code>, or run parallel tasks with scopes:{" "}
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
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong>{ev.actorName}</strong>
                    <span style={{ fontSize: 11, color: "#64748b" }}>#{ev.seqId}</span>
                    <span className={`badge ${ev.visibility === "private" ? "badge-private" : "badge-shared"}`}>
                      {ev.visibility}
                    </span>
                    {ev.metadata?.usage && (
                      <span style={{ fontSize: 10, color: "#94a3b8" }}>
                        {(ev.metadata.usage.inputTokens + ev.metadata.usage.outputTokens).toLocaleString()} tok
                      </span>
                    )}
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      api.setEventVisibility(
                        ev.seqId,
                        ev.visibility === "private" ? "shared" : "private"
                      )
                    }
                    title={
                      ev.visibility === "private"
                        ? "Promote to Shared Context so all agents can see this"
                        : "Make Private so other agents don't spend tokens reading this"
                    }
                  >
                    {ev.visibility === "private" ? <Share2 size={11} /> : <EyeOff size={11} />}
                    <span>{ev.visibility === "private" ? "Share" : "Hide"}</span>
                  </button>
                </div>
                <div className="event-content">{ev.content}</div>
              </div>
            ))}

            {/* Parallel Streaming Lanes */}
            {Object.keys(lanes).length > 0 && (
              <div className="parallel-lanes">
                {Object.values(lanes).map((lane) => (
                  <div key={lane.runId} className="lane-card">
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                      <strong style={{ color: "#38bdf8" }}>{lane.agentName} (Live)</strong>
                      <span style={{ fontSize: 11, color: lane.error ? "#f43f5e" : "#10b981" }}>
                        {lane.error ? "Error" : "Streaming..."}
                      </span>
                    </div>
                    <div className="event-content" style={{ fontSize: 12 }}>
                      {lane.error ? lane.error : lane.text || "..."}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div ref={threadEndRef} />
          </div>

          {/* Composer */}
          <div className="composer">
            <div className="composer-bar">
              <div className="mention-chips">
                {agents
                  .filter((a) => a.enabled)
                  .map((a) => (
                    <button
                      key={a.id}
                      className="btn btn-sm"
                      onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${a.handle} `)}
                    >
                      @{a.handle}
                    </button>
                  ))}
                <button
                  className="btn btn-sm"
                  onClick={() => setComposerText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@all `)}
                >
                  @all
                </button>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  className={`btn btn-sm ${visibility === "private" ? "btn-cyan" : ""}`}
                  onClick={() => setVisibility((v) => (v === "shared" ? "private" : "shared"))}
                  title="Private messages are NOT injected into other agents' context (saves tokens)"
                >
                  {visibility === "private" ? <EyeOff size={11} /> : <Eye size={11} />}
                  <span>{visibility === "private" ? "Private (0 leak)" : "Shared Context"}</span>
                </button>
                <button className="btn btn-sm btn-cyan" onClick={handleSendContextToGemini}>
                  <Sparkles size={11} />
                  <span>Send Context → Gemini Web</span>
                </button>
              </div>
            </div>

            <div className="composer-input-row">
              <textarea
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder="Ask @claude, @codex, @gemini... Or run in parallel: @claude [src/api/**] task A @codex [src/ui/**] task B"
              />
              <button className="btn btn-primary" style={{ height: 42, padding: "0 16px" }} onClick={handleSend}>
                <Send size={14} /> Send
              </button>
            </div>
          </div>
        </main>

        {/* Right Panel: Embedded Gemini Web + Usage + Context Inspector + Locks */}
        {showRightPanel && (
          <aside className="right-panel">
            <div className="panel-tabs">
              <button
                className={`panel-tab ${rightTab === "gemini" ? "active" : ""}`}
                onClick={() => setRightTab("gemini")}
              >
                <Globe size={12} /> Gemini Web
              </button>
              <button
                className={`panel-tab ${rightTab === "usage" ? "active" : ""}`}
                onClick={() => setRightTab("usage")}
              >
                <Activity size={12} /> Usage
              </button>
              <button
                className={`panel-tab ${rightTab === "context" ? "active" : ""}`}
                onClick={() => {
                  setRightTab("context");
                  if (inspectAgentId) void handleInspectContext(inspectAgentId);
                }}
              >
                <Code2 size={12} /> Context
              </button>
              <button
                className={`panel-tab ${rightTab === "locks" ? "active" : ""}`}
                onClick={() => setRightTab("locks")}
              >
                <Lock size={12} /> Locks ({locks.length})
              </button>
            </div>

            <div className="panel-body">
              {rightTab === "gemini" && (
                <>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button className="btn btn-sm btn-cyan" onClick={handleSendContextToGemini}>
                      <Sparkles size={11} /> Send Context
                    </button>
                    {isDesktop ? (
                      <button
                        className="btn btn-sm"
                        onClick={() => window.hivemindDesktop?.reloadGemini()}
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

                  {/* Electron WebContentsView mounts directly over this box */}
                  <div ref={geminiHostRef} className="gemini-host-box">
                    {isDesktop ? (
                      <span>Loading embedded Gemini Web...</span>
                    ) : (
                      <div style={{ padding: 14, textAlign: "center", fontSize: 12 }}>
                        <p style={{ margin: "0 0 8px", color: "#cbd5e1" }}>
                          Run <strong>HiveMindStudio Desktop (Electron)</strong> to embed{" "}
                          <code>gemini.google.com</code> directly here with saved Google login.
                        </p>
                        {geminiBrief && <pre className="code-block">{geminiBrief}</pre>}
                      </div>
                    )}
                  </div>

                  {/* Import Gemini Reply into Shared or Private Blackboard */}
                  <div className="field">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <label>Import Gemini Web Reply into Blackboard</label>
                      <select
                        value={importVisibility}
                        onChange={(e) => setImportVisibility(e.target.value as EventVisibility)}
                        style={{ padding: "2px 6px", fontSize: 11 }}
                      >
                        <option value="private">Private (0 token leak)</option>
                        <option value="shared">Shared (all agents see)</option>
                      </select>
                    </div>
                    <textarea
                      rows={3}
                      value={importText}
                      onChange={(e) => setImportText(e.target.value)}
                      placeholder="Paste helpful answer from Gemini Web here..."
                    />
                    <button className="btn btn-sm btn-primary" onClick={handleImportGeminiReply}>
                      Save Reply to Thread
                    </button>
                  </div>
                </>
              )}

              {rightTab === "usage" && (
                <>
                  <div style={{ fontSize: 12, color: "#94a3b8" }}>
                    Tracks exact API token/cost & CLI rolling-window usage. Edit any agent in Roster to adjust its
                    Quota Ceiling.
                  </div>
                  {usageSummaries.map((u) => (
                    <div key={u.agentId} className="agent-card">
                      <div className="agent-card-top">
                        <strong>{u.agentName}</strong>
                        <span className={`badge ${u.driver === "cli" ? "badge-cli" : "badge-api"}`}>
                          {u.remainingPercent !== undefined ? `${u.remainingPercent}% left` : u.driver}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: "#cbd5e1", marginTop: 6, lineHeight: 1.6 }}>
                        <div>
                          Window ({u.windowHours}h): <strong>{u.windowTotalTokens.toLocaleString()}</strong> tokens (
                          {u.windowRequests} reqs)
                        </div>
                        <div>
                          Cache Read: <strong>{u.windowCacheReadTokens.toLocaleString()}</strong> tok | Est. Cost:{" "}
                          <strong>${u.windowCostUsd.toFixed(4)}</strong>
                        </div>
                        {u.rateLimitRemainingTokens !== undefined && (
                          <div style={{ color: "#38bdf8" }}>
                            Provider Rate-Limit Remaining: {u.rateLimitRemainingTokens.toLocaleString()} tok
                          </div>
                        )}
                      </div>
                      {u.remainingPercent !== undefined && (
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{
                              width: `${u.remainingPercent}%`,
                              background:
                                u.remainingPercent > 40
                                  ? "#10b981"
                                  : u.remainingPercent > 15
                                  ? "#f59e0b"
                                  : "#f43f5e",
                            }}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}

              {rightTab === "context" && (
                <>
                  <div style={{ display: "flex", gap: 6 }}>
                    <select
                      value={inspectAgentId}
                      onChange={(e) => void handleInspectContext(e.target.value)}
                      style={{ flex: 1, background: "#090d16", color: "#f1f5f9", border: "1px solid #25324d", borderRadius: 6, padding: 6 }}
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

              {rightTab === "locks" && (
                <>
                  <div style={{ fontSize: 12, color: "#94a3b8" }}>
                    Tier 1 (Read-Parallel) & Tier 2 (File/Scope Locks) let agents work in parallel on non-overlapping
                    files in the same workspace.
                  </div>
                  {locks.length === 0 ? (
                    <div style={{ fontSize: 12, color: "#64748b", marginTop: 8 }}>No active file/scope locks.</div>
                  ) : (
                    locks.map((l) => (
                      <div key={l.id} className="agent-card">
                        <strong>{l.agentName}</strong>{" "}
                        <span className="badge badge-cli">{l.mode}</span>
                        <div style={{ fontSize: 11, color: "#38bdf8", marginTop: 4 }}>{l.pattern}</div>
                      </div>
                    ))
                  )}
                </>
              )}
            </div>
          </aside>
        )}
      </div>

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
