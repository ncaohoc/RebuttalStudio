import React from "react";
import { Download, Plus, RefreshCw, Settings } from "lucide-react";
import type {
  AgentAvailability,
  AgentConfig,
  AgentRuntimeState,
  AgentUsageSummary,
  DriverKind,
} from "@rebuttal/shared";
import { usageColor } from "../usageFormat";

interface Props {
  agents: AgentConfig[];
  agentStates: Record<string, AgentRuntimeState>;
  availabilityMap: Record<string, AgentAvailability>;
  usageByAgent: Record<string, AgentUsageSummary>;
  rescanning: boolean;
  installingAgentId: string | null;
  onRescan: () => void;
  onAddAgent: () => void;
  onEditAgent: (agent: AgentConfig) => void;
  onToggleAgent: (agent: AgentConfig) => void;
  onSwitchDriver: (agent: AgentConfig, next: DriverKind) => void;
  onInstallCli: (agent: AgentConfig) => void;
}

export const AgentRosterPage: React.FC<Props> = ({
  agents,
  agentStates,
  availabilityMap,
  usageByAgent,
  rescanning,
  installingAgentId,
  onRescan,
  onAddAgent,
  onEditAgent,
  onToggleAgent,
  onSwitchDriver,
  onInstallCli,
}) => {
  return (
    <div style={{ flex: 1, overflowY: "auto", padding: "20px 28px", background: "var(--bg-0)" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 18,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2 style={{ margin: "0 0 4px", fontSize: 18 }}>Agent Roster & Global Setup</h2>
          <div style={{ fontSize: 12, color: "var(--text-2)" }}>
            Install CLIs, configure API keys, toggle CLI/MCP mode, and enable agents globally. Choose who is in
            a room, with their model, effort and role, in its <strong>Members</strong> tab.
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            className="btn"
            onClick={onRescan}
            disabled={rescanning}
            title="Rescan installed CLIs on PATH and check configured API keys"
          >
            <RefreshCw size={13} /> {rescanning ? "Scanning..." : "Scan CLIs"}
          </button>
          <button className="btn btn-primary" onClick={onAddAgent} title="Add a new CLI, MCP, or LLM API agent">
            <Plus size={13} /> Add Agent
          </button>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
          gap: 12,
        }}
      >
        {agents.map((agent) => {
          const st = agentStates[agent.id];
          const avail = availabilityMap[agent.id];
          const isAvailable = avail?.available ?? false;
          const u = usageByAgent[agent.id];
          const used = u?.usedPercent;

          return (
            <div
              key={agent.id}
              className="agent-card"
              style={{
                padding: 14,
                opacity: isAvailable && agent.enabled ? 1 : 0.72,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div className="agent-card-top">
                <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                  <span
                    className={`agent-dot ${st?.status === "working" ? "working" : ""}`}
                    style={{
                      width: 10,
                      height: 10,
                      background: isAvailable ? agent.color : "var(--text-2)",
                      color: agent.color,
                    }}
                  />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: 14,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {agent.name}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-2)" }}>
                      @{agent.handle}
                      {u?.planLabel ? ` · ${u.planLabel}` : ""}
                    </div>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  <label
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, cursor: isAvailable ? "pointer" : "not-allowed" }}
                    title={
                      isAvailable
                        ? "Enable or disable this agent globally"
                        : `Locked: ${avail?.reason ?? "CLI not installed or missing API key"}`
                    }
                  >
                    <input
                      type="checkbox"
                      checked={isAvailable && agent.enabled}
                      disabled={!isAvailable}
                      onChange={() => onToggleAgent(agent)}
                    />
                    <span>{isAvailable && agent.enabled ? "Enabled" : "Off"}</span>
                  </label>
                  <button
                    className="btn btn-sm"
                    onClick={() => onEditAgent(agent)}
                    title="Configure API key, default model, effort, and quota settings"
                  >
                    <Settings size={12} /> Configure
                  </button>
                </div>
              </div>

              {/* Transport & Availability row */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                {agent.driver === "api" ? (
                  <span className="badge badge-api">Direct API ({agent.provider})</span>
                ) : (
                  <div className="driver-toggle" title="Switch between calling this agent via CLI or MCP">
                    <button
                      type="button"
                      className={agent.driver === "cli" ? "active-cli" : ""}
                      style={{ fontSize: 10, padding: "3px 8px" }}
                      onClick={() => onSwitchDriver(agent, "cli")}
                      title="Run this agent via local CLI"
                    >
                      CLI
                    </button>
                    <button
                      type="button"
                      className={agent.driver === "mcp" ? "active-mcp" : ""}
                      style={{ fontSize: 10, padding: "3px 8px" }}
                      onClick={() => onSwitchDriver(agent, "mcp")}
                      title="Run this agent via connected MCP server"
                    >
                      MCP
                    </button>
                  </div>
                )}

                <span
                  className={`badge ${isAvailable ? "badge-shared" : "badge-cli"}`}
                  style={{ color: isAvailable ? undefined : "var(--rose)" }}
                >
                  {isAvailable
                    ? used !== undefined
                      ? `Ready · ${Math.max(0, 100 - used)}% left`
                      : "Ready"
                    : agent.driver === "cli"
                    ? "CLI not installed"
                    : agent.driver === "mcp"
                    ? "MCP disconnected"
                    : "No API key"}
                </span>
              </div>

              <div
                style={{
                  fontSize: 11,
                  color: "var(--text-2)",
                  overflowWrap: "anywhere",
                  lineHeight: 1.45,
                }}
              >
                {avail?.reason ?? "Checking availability..."}
              </div>

              {!isAvailable &&
                agent.driver === "cli" &&
                ["claude", "codex", "gemini", "qwen"].includes(agent.cliPreset ?? "") && (
                  <button
                    type="button"
                    className="btn btn-sm btn-cyan"
                    style={{ width: "100%", justifyContent: "center" }}
                    disabled={installingAgentId !== null}
                    onClick={() => onInstallCli(agent)}
                    title={`Install official ${agent.name} CLI globally via npm`}
                  >
                    <Download size={12} />
                    <span>{installingAgentId === agent.id ? "Installing CLI..." : "Install CLI"}</span>
                  </button>
                )}

              {isAvailable && used !== undefined && (
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{
                      width: `${Math.max(0, 100 - used)}%`,
                      background: usageColor(used),
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
