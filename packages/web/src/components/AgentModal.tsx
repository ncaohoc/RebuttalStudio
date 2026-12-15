import React, { useState } from "react";
import type { AgentConfig, ApiProvider, CliPreset, DriverKind, EffortLevel, ProjectAgentRole } from "@hivemind/shared";

interface Props {
  initial?: AgentConfig;
  projectRole?: ProjectAgentRole;
  onClose: () => void;
  onSave: (
    agent: AgentConfig,
    roleUpdate?: { roleFlag: string; model?: string; effort?: EffortLevel; scopes?: string[] }
  ) => Promise<void>;
}

export const AgentModal: React.FC<Props> = ({ initial, projectRole, onClose, onSave }) => {
  const [name, setName] = useState(initial?.name ?? "New Agent");
  const [handle, setHandle] = useState(initial?.handle ?? "agent");
  const [driver, setDriver] = useState<DriverKind>(initial?.driver ?? "cli");
  const [color, setColor] = useState(initial?.color ?? "#38bdf8");
  const [provider, setProvider] = useState<ApiProvider>(initial?.provider ?? "openai-compatible");
  const [model, setModel] = useState(projectRole?.model ?? initial?.model ?? "");
  const [effort, setEffort] = useState<EffortLevel>(projectRole?.effort ?? initial?.effort ?? "medium");
  const [roleFlag, setRoleFlag] = useState(projectRole?.roleFlag ?? initial?.roleFlag ?? "");
  const [planLabel, setPlanLabel] = useState(initial?.planLabel ?? "");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyEnv, setApiKeyEnv] = useState(initial?.apiKeyEnv ?? "");
  const [cliPreset, setCliPreset] = useState<CliPreset>(initial?.cliPreset ?? "claude");
  const [cliCommand, setCliCommand] = useState(initial?.cliCommand ?? "claude");
  const [mcpServerName, setMcpServerName] = useState(initial?.mcpServerName ?? initial?.handle ?? "");
  const [mcpToolName, setMcpToolName] = useState(initial?.mcpToolName ?? "");
  const [mcpPromptArg, setMcpPromptArg] = useState(initial?.mcpPromptArg ?? "prompt");
  const [quotaWindowHours, setQuotaWindowHours] = useState(String(initial?.quotaWindowHours ?? 5));
  const [quotaCeilingTokens, setQuotaCeilingTokens] = useState(
    initial?.quotaCeilingTokens ? String(initial.quotaCeilingTokens) : ""
  );
  const [quotaCeilingUsd, setQuotaCeilingUsd] = useState(
    initial?.quotaCeilingUsd ? String(initial.quotaCeilingUsd) : ""
  );
  const [systemPrompt, setSystemPrompt] = useState(initial?.systemPrompt ?? "");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = initial?.id ?? `${handle.toLowerCase().replace(/[^a-z0-9_-]/g, "")}-${Date.now()}`;
    await onSave(
      {
        id,
        name: name.trim(),
        handle: handle.trim().toLowerCase(),
        color,
        enabled: initial?.enabled ?? true,
        isManager: initial?.isManager,
        driver,
        provider: driver === "api" ? provider : undefined,
        model: model.trim() || undefined,
        effort,
        roleFlag: roleFlag.trim() || undefined,
        planLabel: planLabel.trim() || undefined,
        baseUrl: driver === "api" && baseUrl.trim() ? baseUrl.trim() : undefined,
        apiKey: driver === "api" && apiKey.trim() ? apiKey.trim() : undefined,
        apiKeyEnv: driver === "api" && apiKeyEnv.trim() ? apiKeyEnv.trim() : undefined,
        cliPreset: driver === "cli" ? cliPreset : initial?.cliPreset,
        cliCommand: driver === "cli" ? cliCommand.trim() : initial?.cliCommand,
        cliArgs: initial?.cliArgs,
        mcpServerName: mcpServerName.trim() || undefined,
        mcpToolName: mcpToolName.trim() || undefined,
        mcpPromptArg: mcpPromptArg.trim() || undefined,
        quotaWindowHours: Number(quotaWindowHours) || 5,
        quotaCeilingTokens: quotaCeilingTokens ? Number(quotaCeilingTokens) : undefined,
        quotaCeilingUsd: quotaCeilingUsd ? Number(quotaCeilingUsd) : undefined,
        systemPrompt: systemPrompt.trim() || undefined,
      },
      projectRole || roleFlag.trim() || model.trim()
        ? {
            roleFlag: roleFlag.trim() || "Worker",
            model: model.trim() || undefined,
            effort,
            scopes: projectRole?.scopes, // saving replaces the whole role; keep scopes set in the Roles tab
          }
        : undefined
    );
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: 14 }}>{initial ? "Edit Agent" : "Add Agent"}</strong>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
          <div className="field">
            <label>Display Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="field">
            <label>@Handle</label>
            <input value={handle} onChange={(e) => setHandle(e.target.value)} required />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
          <div className="field">
            <label>Driver Mode</label>
            <select value={driver} onChange={(e) => setDriver(e.target.value as DriverKind)}>
              <option value="cli">CLI Harness (Claude / Codex / Gemini / Qwen / Agy)</option>
              <option value="mcp">MCP Agent (Call via Connected MCP Server)</option>
              <option value="api">Direct LLM API (OpenAI / Anthropic / Gemini)</option>
            </select>
          </div>
          <div className="field">
            <label>Accent Color</label>
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} style={{ height: 32 }} />
          </div>
        </div>

        {driver === "cli" ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
            <div className="field">
              <label>CLI Preset</label>
              <select
                value={cliPreset}
                onChange={(e) => {
                  const p = e.target.value as CliPreset;
                  setCliPreset(p);
                  if (p !== "custom") setCliCommand(p);
                }}
              >
                <option value="claude">Claude Code (`claude`)</option>
                <option value="codex">Codex CLI (`codex`)</option>
                <option value="gemini">Gemini CLI (`gemini`)</option>
                <option value="qwen">Qwen Code CLI (`qwen`)</option>
                <option value="agy">Antigravity CLI (`agy`)</option>
                <option value="custom">Custom CLI</option>
              </select>
            </div>
            <div className="field">
              <label>Executable Command</label>
              <input value={cliCommand} onChange={(e) => setCliCommand(e.target.value)} />
            </div>
          </div>
        ) : driver === "mcp" ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
            <div className="field">
              <label>MCP Server Name</label>
              <input
                value={mcpServerName}
                onChange={(e) => setMcpServerName(e.target.value)}
                placeholder={handle}
              />
            </div>
            <div className="field">
              <label>MCP Tool (optional)</label>
              <input
                value={mcpToolName}
                onChange={(e) => setMcpToolName(e.target.value)}
                placeholder="auto-detect"
              />
            </div>
            <div className="field">
              <label>Prompt Arg Name</label>
              <input
                value={mcpPromptArg}
                onChange={(e) => setMcpPromptArg(e.target.value)}
                placeholder="prompt"
              />
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
              <div className="field">
                <label>API Provider</label>
                <select value={provider} onChange={(e) => setProvider(e.target.value as ApiProvider)}>
                  <option value="anthropic">Anthropic</option>
                  <option value="openai">OpenAI</option>
                  <option value="gemini">Gemini API</option>
                  <option value="openai-compatible">OpenAI-Compatible (Ollama/OpenRouter)</option>
                </select>
              </div>
              <div className="field">
                <label>Model</label>
                <input value={model} onChange={(e) => setModel(e.target.value)} />
              </div>
            </div>
            <div className="field">
              <label>Base URL (optional)</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="e.g. http://localhost:11434/v1"
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
              <div className="field">
                <label>API Key (direct)</label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={initial?.hasApiKey ? "•••••••• (saved)" : ""}
                />
              </div>
              <div className="field">
                <label>Or Env Var Name</label>
                <input
                  value={apiKeyEnv}
                  onChange={(e) => setApiKeyEnv(e.target.value)}
                  placeholder="OPENAI_API_KEY"
                />
              </div>
            </div>
          </>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
          <div className="field">
            <label>Project Role Flag</label>
            <input
              value={roleFlag}
              onChange={(e) => setRoleFlag(e.target.value)}
              placeholder="Backend / Frontend / QA"
            />
          </div>
          <div className="field">
            <label>Model (CLI & API)</label>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="opus / sonnet / gpt-5"
            />
          </div>
          <div className="field">
            <label>Effort Level</label>
            <select value={effort} onChange={(e) => setEffort(e.target.value as EffortLevel)}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
          <div className="field">
            <label>Plan Label</label>
            <input
              value={planLabel}
              onChange={(e) => setPlanLabel(e.target.value)}
              placeholder="Max / Pro / Plus"
            />
          </div>
          <div className="field">
            <label>Window (hrs)</label>
            <input
              type="number"
              value={quotaWindowHours}
              onChange={(e) => setQuotaWindowHours(e.target.value)}
            />
          </div>
          <div className="field">
            <label>Token Ceiling</label>
            <input
              type="number"
              value={quotaCeilingTokens}
              onChange={(e) => setQuotaCeilingTokens(e.target.value)}
              placeholder="optional"
            />
          </div>
          <div className="field">
            <label>Budget USD</label>
            <input
              type="number"
              step="0.5"
              value={quotaCeilingUsd}
              onChange={(e) => setQuotaCeilingUsd(e.target.value)}
              placeholder="optional"
            />
          </div>
        </div>

        <div className="field">
          <label>Custom System Instructions (optional)</label>
          <textarea
            rows={2}
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="Role, coding style, or focus area..."
          />
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary">
            Save Agent
          </button>
        </div>
      </form>
    </div>
  );
};
