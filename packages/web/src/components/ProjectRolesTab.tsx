import React, { useEffect, useState } from "react";
import { Crown, RotateCcw, Save } from "lucide-react";
import type {
  AgentConfig,
  EffortLevel,
  ProjectAgentRole,
  ProjectInfo,
} from "@hivemind/shared";

interface Props {
  project: ProjectInfo | null;
  readyAgents: AgentConfig[];
  projectRoles: Record<string, ProjectAgentRole>;
  onToggleManager: (agent: AgentConfig) => Promise<void>;
  onSaveRole: (
    agentId: string,
    role: { roleFlag: string; model?: string; effort?: EffortLevel; scopes?: string[] }
  ) => Promise<void>;
  onClearRole: (agentId: string) => Promise<void>;
  onOpenRoster: () => void;
}

interface DraftRow {
  roleFlag: string;
  model: string;
  effort: EffortLevel;
  scopes: string;
}

export const ProjectRolesTab: React.FC<Props> = ({
  project,
  readyAgents,
  projectRoles,
  onToggleManager,
  onSaveRole,
  onClearRole,
  onOpenRoster,
}) => {
  const [drafts, setDrafts] = useState<Record<string, DraftRow>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    const next: Record<string, DraftRow> = {};
    for (const a of readyAgents) {
      const r = projectRoles[a.id];
      next[a.id] = {
        roleFlag: r?.roleFlag ?? a.roleFlag ?? "",
        model: r?.model ?? a.model ?? "",
        effort: r?.effort ?? a.effort ?? "medium",
        scopes: r?.scopes?.join(", ") ?? "",
      };
    }
    setDrafts(next);
  }, [project?.id, readyAgents, projectRoles]);

  const updateDraft = (agentId: string, patch: Partial<DraftRow>) => {
    setDrafts((prev) => ({
      ...prev,
      [agentId]: {
        ...(prev[agentId] ?? { roleFlag: "", model: "", effort: "medium", scopes: "" }),
        ...patch,
      },
    }));
  };

  if (!project) {
    return (
      <div style={{ padding: 24, color: "var(--text-2)" }}>
        Select or open a project first to configure project roles.
      </div>
    );
  }

  return (
    <div style={{ flex: 1, overflowY: "auto", padding: "18px 22px" }}>
      <div style={{ marginBottom: 14 }}>
        <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>
          Project Roles &amp; Manager — <span style={{ color: "var(--cyan)" }}>{project.name}</span>
        </h3>
        <div style={{ fontSize: 12, color: "var(--text-2)" }}>
          Assign a <strong>Manager</strong> (receives unmentioned requests first and delegates sub-tasks) and
          customize each agent&apos;s <strong>Role Flag</strong>, <strong>Model</strong>, <strong>Effort</strong>,
          and default file scopes for all sessions in this project.
        </div>
      </div>

      {readyAgents.length === 0 ? (
        <div className="agent-card" style={{ padding: 16 }}>
          <div style={{ marginBottom: 8, color: "var(--text-1)" }}>
            No available agents enabled yet. Set up your CLIs or API keys in <strong>Agent Roster</strong> first.
          </div>
          <button className="btn btn-primary btn-sm" onClick={onOpenRoster}>
            Go to Agent Roster
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {readyAgents.map((agent) => {
            const isMgr = project.managerAgentId === agent.id;
            const saved = projectRoles[agent.id];
            const d = drafts[agent.id] ?? { roleFlag: "", model: "", effort: "medium" as EffortLevel, scopes: "" };
            return (
              <div
                key={agent.id}
                className="agent-card"
                style={{
                  padding: 12,
                  borderColor: isMgr ? "rgba(245, 158, 11, 0.7)" : undefined,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 10,
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="agent-dot" style={{ background: agent.color }} />
                    <strong>{agent.name}</strong>
                    <span style={{ fontSize: 11, color: "var(--text-2)" }}>@{agent.handle}</span>
                    <span className={`badge ${agent.driver === "api" ? "badge-api" : "badge-cli"}`}>
                      {agent.driver}
                    </span>
                    {saved && (
                      <span
                        className={`badge ${saved.source === "manager" ? "badge-shared" : "badge-private"}`}
                        title={
                          saved.source === "manager"
                            ? "The Manager suggested this role and may update it"
                            : "The Manager never changes this role. Roles saved before this was tracked also show here."
                        }
                      >
                        {saved.source === "manager" ? "Suggested by Manager" : "Set by you"}
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {saved && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => void onClearRole(agent.id)}
                        title="Forget this saved role, so the Manager can suggest one"
                      >
                        <RotateCcw size={12} /> Let Manager choose
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{
                        background: isMgr ? "rgba(245, 158, 11, 0.22)" : undefined,
                        borderColor: isMgr ? "var(--amber)" : undefined,
                        color: isMgr ? "var(--amber)" : undefined,
                      }}
                      onClick={() => void onToggleManager(agent)}
                      title={
                        isMgr
                          ? `Current Manager for "${project.name}" (click to clear)`
                          : `Set ${agent.name} as Manager for "${project.name}"`
                      }
                    >
                      <Crown size={12} />
                      <span>{isMgr ? "Project Manager" : "Set as Manager"}</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={savingId === agent.id}
                      onClick={async () => {
                        setSavingId(agent.id);
                        try {
                          const scopes = d.scopes
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean);
                          await onSaveRole(agent.id, {
                            roleFlag: d.roleFlag.trim() || "Worker",
                            model: d.model.trim() || undefined,
                            effort: d.effort,
                            scopes: scopes.length > 0 ? scopes : undefined,
                          });
                        } finally {
                          setSavingId(null);
                        }
                      }}
                      title="Save role flag, model, effort, and default scopes for this project"
                    >
                      <Save size={12} />
                      <span>{savingId === agent.id ? "Saving..." : "Save Role"}</span>
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                    gap: 8,
                  }}
                >
                  <div className="field">
                    <label>Role Flag</label>
                    <input
                      value={d.roleFlag}
                      onChange={(e) => updateDraft(agent.id, { roleFlag: e.target.value })}
                      placeholder="Backend / Frontend / QA"
                    />
                  </div>
                  <div className="field">
                    <label>Model</label>
                    <input
                      value={d.model}
                      onChange={(e) => updateDraft(agent.id, { model: e.target.value })}
                      placeholder="opus / sonnet / gpt-5"
                    />
                  </div>
                  <div className="field">
                    <label>Effort</label>
                    <select
                      value={d.effort}
                      onChange={(e) => updateDraft(agent.id, { effort: e.target.value as EffortLevel })}
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>Default Scopes (optional)</label>
                    <input
                      value={d.scopes}
                      onChange={(e) => updateDraft(agent.id, { scopes: e.target.value })}
                      placeholder="src/api/**, packages/core/**"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
