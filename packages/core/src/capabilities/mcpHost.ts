import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { McpServerConfig, McpServerStatus, McpToolInfo } from "@hivemind/shared";
import { LEGACY_WORKSPACE_DIR, WORKSPACE_DIR, studioDataDir } from "../workspace/appDirs.js";

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioMcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private buf = "";
  public tools: McpToolInfo[] = [];
  public connected = false;
  public error?: string;

  constructor(public readonly config: McpServerConfig) {}

  async connect(): Promise<void> {
    this.disconnect();
    this.error = undefined;

    try {
      this.proc = spawn(this.config.command, this.config.args ?? [], {
        shell: process.platform === "win32",
        env: { ...process.env, ...(this.config.env ?? {}) },
      });

      this.proc.stdout.on("data", (chunk: Buffer) => {
        this.buf += chunk.toString("utf8");
        const lines = this.buf.split(/\r?\n/);
        this.buf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const msg = JSON.parse(trimmed) as {
              id?: number;
              result?: unknown;
              error?: { message?: string };
            };
            if (typeof msg.id === "number") {
              const p = this.pending.get(msg.id);
              if (p) {
                clearTimeout(p.timer);
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(msg.error.message || "MCP error"));
                else p.resolve(msg.result);
              }
            }
          } catch {
            // ignore non-JSON stdout
          }
        }
      });

      this.proc.on("error", (err) => {
        this.connected = false;
        this.error = err.message;
      });

      this.proc.on("close", () => {
        this.connected = false;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server "${this.config.name}" closed`));
        }
        this.pending.clear();
      });

      await this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "RebuttalStudio", version: "0.4.0" },
      });

      this.notify("notifications/initialized", {});

      const listRes = (await this.request("tools/list", {})) as {
        tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
      };

      this.tools = (listRes?.tools ?? []).map((t) => ({
        serverName: this.config.name,
        name: t.name,
        qualifiedName: `mcp__${this.config.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__${t.name}`,
        description: t.description ?? "",
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      }));
      this.connected = true;
    } catch (err: unknown) {
      this.connected = false;
      this.error = err instanceof Error ? err.message : String(err);
      this.disconnect();
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (!this.proc?.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.config.name}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<string> {
    const res = (await this.request("tools/call", { name: toolName, arguments: args }, 45_000)) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const text = (res?.content ?? [])
      .map((c) => c.text ?? JSON.stringify(c))
      .join("\n");
    return res?.isError ? `MCP Tool Error: ${text}` : text || "(empty MCP result)";
  }

  getStatus(): McpServerStatus {
    return {
      name: this.config.name,
      command: [this.config.command, ...(this.config.args ?? [])].join(" "),
      connected: this.connected,
      toolCount: this.tools.length,
      tools: this.tools,
      error: this.error,
    };
  }

  disconnect(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.connected = false;
  }
}

export class SharedMcpHost {
  private clients = new Map<string, StdioMcpClient>();
  private configPath: string;
  private onChange?: (servers: McpServerStatus[]) => void;

  constructor(configPath?: string, onChange?: (servers: McpServerStatus[]) => void) {
    this.configPath = configPath ?? path.join(studioDataDir(), "mcp.json");
    this.onChange = onChange;
  }

  loadConfigs(workspacePath?: string): McpServerConfig[] {
    const configs = new Map<string, McpServerConfig>();
    const paths = [this.configPath];
    if (workspacePath) {
      // Later files win
      for (const d of [LEGACY_WORKSPACE_DIR, WORKSPACE_DIR]) paths.push(path.join(workspacePath, d, "mcp.json"));
    }

    for (const p of paths) {
      if (!fs.existsSync(p)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(p, "utf8")) as {
          mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string>; enabled?: boolean }>;
        };
        for (const [name, cfg] of Object.entries(raw.mcpServers ?? {})) {
          configs.set(name, { name, ...cfg });
        }
      } catch {
        // ignore invalid json
      }
    }
    return Array.from(configs.values());
  }

  async addServerConfig(cfg: McpServerConfig): Promise<McpServerStatus[]> {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    let data: { mcpServers: Record<string, Omit<McpServerConfig, "name">> } = { mcpServers: {} };
    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
        if (parsed?.mcpServers) data = parsed;
      } catch {
        // overwrite malformed
      }
    }
    const { name, ...rest } = cfg;
    data.mcpServers[name] = rest;
    fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2), "utf8");

    const client = new StdioMcpClient(cfg);
    this.clients.set(name, client);
    if (cfg.enabled !== false) {
      await client.connect();
    }
    const statuses = this.listStatuses();
    this.onChange?.(statuses);
    return statuses;
  }

  removeServerConfig(name: string): McpServerStatus[] {
    const client = this.clients.get(name);
    if (client) {
      client.disconnect();
      this.clients.delete(name);
    }
    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
        if (parsed?.mcpServers?.[name]) {
          delete parsed.mcpServers[name];
          fs.writeFileSync(this.configPath, JSON.stringify(parsed, null, 2), "utf8");
        }
      } catch {
        // ignore
      }
    }
    const statuses = this.listStatuses();
    this.onChange?.(statuses);
    return statuses;
  }

  async syncAndConnect(workspacePath?: string): Promise<McpServerStatus[]> {
    const configs = this.loadConfigs(workspacePath);
    const activeNames = new Set(configs.map((c) => c.name));

    for (const [name, client] of this.clients.entries()) {
      if (!activeNames.has(name)) {
        client.disconnect();
        this.clients.delete(name);
      }
    }

    await Promise.all(
      configs.map(async (cfg) => {
        if (cfg.enabled === false) return;
        let client = this.clients.get(cfg.name);
        if (!client) {
          client = new StdioMcpClient(cfg);
          this.clients.set(cfg.name, client);
        }
        if (!client.connected) {
          await client.connect();
        }
      })
    );

    const statuses = this.listStatuses();
    this.onChange?.(statuses);
    return statuses;
  }

  listStatuses(): McpServerStatus[] {
    return Array.from(this.clients.values()).map((c) => c.getStatus());
  }

  listAllTools(): McpToolInfo[] {
    const out: McpToolInfo[] = [];
    for (const c of this.clients.values()) {
      if (c.connected) out.push(...c.tools);
    }
    return out;
  }

  async callQualifiedTool(qualifiedName: string, args: Record<string, unknown>): Promise<string> {
    for (const c of this.clients.values()) {
      if (!c.connected) continue;
      const tool = c.tools.find((t) => t.qualifiedName === qualifiedName);
      if (tool) {
        return c.callTool(tool.name, args);
      }
    }
    return `Error: MCP tool not found or server disconnected: ${qualifiedName}`;
  }

  closeAll(): void {
    for (const c of this.clients.values()) c.disconnect();
    this.clients.clear();
  }
}
