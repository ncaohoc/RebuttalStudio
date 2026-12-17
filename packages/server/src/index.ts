import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { StudioOrchestrator, isPathInside, isPreviewable, studioDbPath } from "@rebuttal/core";
import type {
  AgentConfig,
  ApprovalPolicy,
  EventVisibility,
  GitPermission,
  ImportExternalReplyRequest,
  McpServerConfig,
  SendMessageRequest,
  ServerWsMessage,
} from "@rebuttal/shared";

import { TerminalManager } from "./terminals.js";

const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

interface WsSocket {
  readyState: number;
  send(data: string): void;
  on(event: "close", listener: () => void): void;
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  webDistDir?: string;
  defaultProjectDir?: string; // Default: Documents/RebuttalStudio
  installDir?: string; // Set by the installed app: no project may live in there
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

/** Finds a previewable file from a path relative to the workspace or an absolute one. */
function resolvePreviewFile(workspacePath: string, requested: string): string | null {
  const root = path.resolve(workspacePath);
  const candidates = [path.resolve(root, requested.replace(/^[/\\]+/, "")), path.resolve(requested)];
  // Once a worktree is merged and removed, its files live on in the workspace
  const fromWorktree = requested.match(/[/\\]\.rebuttal[/\\]worktrees[/\\][^/\\]+[/\\](.+)$/);
  if (fromWorktree) candidates.push(path.resolve(root, fromWorktree[1]));
  return candidates.find((c) => fs.existsSync(c) && isPreviewable(root, c)) ?? null;
}

export async function startStudioServer(options: StartServerOptions = {}) {
  const port = options.port ?? Number(process.env.REBUTTAL_PORT ?? 4317);
  const host = options.host ?? "127.0.0.1";
  const customDbPath = options.dbPath ?? process.env.REBUTTAL_DB_PATH;
  const dbPath = customDbPath ?? studioDbPath();

  const orchestrator = new StudioOrchestrator(dbPath);
  if (options.defaultProjectDir) orchestrator.defaultProjectDir = options.defaultProjectDir;
  if (options.installDir) orchestrator.moveProjectOutOf(options.installDir);
  await orchestrator.init();

  const app = Fastify({ logger: false, forceCloseConnections: true });

  // Reject non-loopback Host headers so a DNS-rebinding website cannot read local APIs as "same origin"
  const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", host.toLowerCase()]);
  app.addHook("onRequest", async (req, reply) => {
    const hostname = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!allowedHosts.has(hostname)) {
      return reply.code(403).send({ error: "Forbidden host" });
    }
    // CORS does not cover WebSockets, so any open website could otherwise listen to /ws
    if (req.headers.origin && !LOCAL_ORIGIN_RE.test(req.headers.origin)) {
      return reply.code(403).send({ error: "Forbidden origin" });
    }
  });

  // A refused WebSocket upgrade otherwise keeps its socket open, which also blocks shutdown
  app.addHook("onResponse", async (req, reply) => {
    if (req.headers.upgrade && reply.statusCode >= 400) req.raw.socket.destroySoon();
  });

  // Fix P0 #1: Restrict CORS to localhost origins only (blocks arbitrary websites from calling local APIs)
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || LOCAL_ORIGIN_RE.test(origin)) {
        cb(null, true);
      } else {
        cb(new Error("Forbidden origin"), false);
      }
    },
  });
  await app.register(websocket);

  app.addHook("onClose", async () => {
    orchestrator.stopAllRuns();
    orchestrator.mcpHost.closeAll();
    terminals.killAll();
  });

  const terminals = new TerminalManager();
  const clients = new Set<WsSocket>();
  orchestrator.on("ws", (msg: ServerWsMessage) => {
    const payload = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  });

  app.get("/api/health", async () => ({ ok: true, name: "RebuttalStudio", port }));

  // --- Projects ---
  app.get("/api/projects", async () => ({ projects: orchestrator.listProjects() }));

  app.post<{ Body: { path: string; name?: string } }>("/api/projects", async (req, reply) => {
    try {
      return { project: orchestrator.openProject(req.body.path, req.body.name) };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/projects/default", async () => ({ project: orchestrator.openDefaultProject() }));

  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    const project = orchestrator.listProjects().find((p) => p.id === req.params.id);
    if (project) terminals.kill(path.resolve(project.path));
    orchestrator.deleteProject(req.params.id);
    return { ok: true };
  });

  // --- Lineups: the members of a project's new rooms, and of one room ---
  const lineups = {
    projects: [orchestrator.getProjectLineup, orchestrator.setProjectLineup],
    sessions: [orchestrator.getSessionLineup, orchestrator.setSessionLineup],
  } as const;
  for (const [kind, [get, set]] of Object.entries(lineups)) {
    app.get<{ Params: { id: string } }>(`/api/${kind}/:id/lineup`, async (req) => get.call(orchestrator, req.params.id));
    app.put<{ Params: { id: string }; Body: { members?: unknown } }>(`/api/${kind}/:id/lineup`, async (req, reply) => {
      try {
        return set.call(orchestrator, req.params.id, req.body?.members);
      } catch (err: unknown) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  app.get<{ Params: { id: string } }>("/api/agents/:id/models", async (req) => ({
    models: await orchestrator.listAgentModels(req.params.id),
  }));

  // --- Sessions ---
  app.get<{ Querystring: { projectId?: string } }>("/api/sessions", async (req) => ({
    sessions: orchestrator.listSessions(req.query.projectId),
  }));

  app.post<{ Body: { title?: string; workspacePath?: string; projectId?: string } }>(
    "/api/sessions",
    async (req) => {
      const title = req.body?.title?.trim() || `Thread ${new Date().toLocaleTimeString()}`;
      const workspacePath =
        req.body?.workspacePath?.trim() || (req.body?.projectId ? "" : orchestrator.openDefaultProject().path);
      const session = orchestrator.createSession(title, workspacePath, req.body?.projectId);
      return { session };
    }
  );

  app.patch<{ Params: { id: string }; Body: { workspacePath: string } }>(
    "/api/sessions/:id/workspace",
    async (req) => {
      orchestrator.updateSessionWorkspace(req.params.id, req.body.workspacePath);
      return { session: orchestrator.getSession(req.params.id) };
    }
  );

  app.get<{ Params: { id: string } }>("/api/sessions/:id/context", async (req) => ({
    context: orchestrator.getRoomContext(req.params.id) ?? null,
  }));

  app.post<{ Params: { id: string } }>("/api/sessions/:id/compact", async (req, reply) => {
    try {
      return { event: await orchestrator.compactSession(req.params.id) };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Events & Messages ---
  app.get<{ Params: { id: string } }>("/api/sessions/:id/events", async (req) => ({
    events: orchestrator.listEvents(req.params.id),
  }));

  app.post<{ Body: SendMessageRequest }>("/api/messages", async (req) => {
    return orchestrator.sendMessage(req.body);
  });

  app.patch<{ Params: { seqId: string }; Body: { visibility: EventVisibility } }>(
    "/api/events/:seqId/visibility",
    async (req) => {
      const updated = orchestrator.promoteEventVisibility(
        Number(req.params.seqId),
        req.body.visibility
      );
      return { event: updated };
    }
  );

  // --- Gemini Web Bridge ---
  app.post<{ Body: { sessionId: string; question?: string } }>(
    "/api/gemini-bridge/brief",
    async (req) => {
      const brief = orchestrator.buildGeminiBrief(req.body.sessionId, req.body.question);
      return { brief };
    }
  );

  app.post<{ Body: ImportExternalReplyRequest }>("/api/gemini-bridge/import", async (req) => {
    const event = orchestrator.importExternalReply(req.body);
    return { event };
  });

  // --- Context Inspector ---
  app.get<{ Querystring: { sessionId: string; agentId: string } }>(
    "/api/context-preview",
    async (req) => {
      return orchestrator.previewCompiledContext(req.query.sessionId, req.query.agentId);
    }
  );

  // --- Agents & Availability Doctor ---
  app.get<{ Querystring: { sessionId?: string } }>("/api/agents", async (req) => ({
    agents: orchestrator.listPublicAgents(),
    states: orchestrator.getAgentStates(req.query.sessionId),
    availability: orchestrator.listAvailability(),
  }));

  app.post<{ Querystring: { sessionId?: string } }>("/api/agents/rescan", async (req) => {
    const availability = await orchestrator.refreshAvailability(true);
    return {
      agents: orchestrator.listPublicAgents(),
      states: orchestrator.getAgentStates(req.query.sessionId),
      availability,
      summaries: orchestrator.getUsageSummaries(req.query.sessionId),
    };
  });

  app.post<{ Params: { id: string }; Querystring: { sessionId?: string } }>(
    "/api/agents/:id/install-cli",
    async (req) => {
      const result = await orchestrator.installAgentCli(req.params.id);
      return {
        ...result,
        agents: orchestrator.listPublicAgents(),
        availability: orchestrator.listAvailability(),
        summaries: orchestrator.getUsageSummaries(req.query.sessionId),
      };
    }
  );

  app.post("/api/runs/stop", async () => ({
    stopped: orchestrator.stopAllRuns(),
  }));

  app.put<{ Body: AgentConfig }>("/api/agents", async (req) => {
    return orchestrator.upsertAgent(req.body);
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    orchestrator.deleteAgent(req.params.id);
    return { ok: true };
  });

  // --- Usage, Skills, Locks ---
  app.get<{ Querystring: { sessionId?: string; refresh?: string } }>("/api/usage", async (req) => {
    // Only an explicit "Refresh" click waits for the provider; page loads stay instant
    if (req.query.refresh === "1") await orchestrator.refreshLiveQuotas(true);
    else orchestrator.refreshLiveQuotasInBackground(req.query.sessionId);
    return {
      summaries: orchestrator.getUsageSummaries(req.query.sessionId),
    };
  });

  app.get<{ Querystring: { sessionId?: string } }>("/api/skills", async (req) => ({
    skills: orchestrator.listSkills(req.query.sessionId),
  }));

  app.get("/api/locks", async () => ({
    locks: orchestrator.listLocks(),
  }));

  // --- Shared MCP Host ---
  app.get("/api/mcp", async () => ({
    servers: orchestrator.listMcpServers(),
  }));

  app.post<{ Body: { sessionId?: string } }>("/api/mcp/sync", async (req) => ({
    servers: await orchestrator.syncMcpServers(req.body?.sessionId),
  }));

  app.post<{ Body: McpServerConfig }>("/api/mcp", async (req) => ({
    servers: await orchestrator.addMcpServer(req.body),
  }));

  app.delete<{ Params: { name: string } }>("/api/mcp/:name", async (req) => ({
    servers: orchestrator.removeMcpServer(req.params.name),
  }));

  // --- Approval Gate ---
  app.get("/api/approvals", async () => ({
    policy: orchestrator.getApprovalPolicy(),
    pending: orchestrator.listPendingApprovals(),
    gitPermission: orchestrator.getGitPermission(),
  }));

  app.patch<{ Body: { level: GitPermission } }>("/api/approvals/git", async (req, reply) => {
    const level = req.body?.level;
    if (!["view", "sync", "full"].includes(level)) return reply.code(400).send({ error: "Unknown Git permission" });
    orchestrator.setGitPermission(level);
    return { level };
  });

  app.patch<{ Body: { policy: ApprovalPolicy } }>("/api/approvals/policy", async (req) => {
    orchestrator.setApprovalPolicy(req.body.policy);
    return { policy: orchestrator.getApprovalPolicy() };
  });

  app.post<{ Params: { id: string }; Body: { approved: boolean } }>(
    "/api/approvals/:id/resolve",
    async (req) => ({
      approval: orchestrator.resolveApproval(req.params.id, Boolean(req.body.approved)),
    })
  );

  // --- Repo File Explorer (jailed to active session workspace) ---
  const IGNORED_FS_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".venv", "__pycache__"]);
  const BINARY_FS_RE = /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|7z|exe|dll|so|dylib|mp4|mp3|wav|woff2?|ttf|eot|db|sqlite)$/i;

  app.get<{ Params: { id: string }; Querystring: { dir?: string } }>(
    "/api/sessions/:id/fs/list",
    async (req, reply) => {
      const session = orchestrator.getSession(req.params.id);
      if (!session) return reply.code(404).send({ error: "Session not found" });
      const root = path.resolve(session.workspacePath);
      const relDir = (req.query.dir ?? "").replace(/^[/\\]+/, "");
      const target = path.resolve(root, relDir);
      if (!isPathInside(root, target) || !fs.existsSync(target)) {
        return reply.code(400).send({ error: "Invalid directory" });
      }
      const entries = fs
        .readdirSync(target, { withFileTypes: true })
        .filter((e) => !(e.isDirectory() && IGNORED_FS_DIRS.has(e.name)))
        .map((e) => {
          const abs = path.join(target, e.name);
          const rel = path.relative(root, abs).replace(/\\/g, "/");
          let size = 0;
          if (e.isFile()) {
            try {
              size = fs.statSync(abs).size;
            } catch {
              size = 0;
            }
          }
          return {
            name: e.name,
            relPath: rel,
            absPath: abs,
            kind: e.isDirectory() ? ("folder" as const) : ("file" as const),
            size,
          };
        })
        .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1));
      return { root, relDir, entries };
    }
  );

  app.get<{ Params: { id: string }; Querystring: { path: string } }>(
    "/api/sessions/:id/fs/read",
    async (req, reply) => {
      const session = orchestrator.getSession(req.params.id);
      if (!session) return reply.code(404).send({ error: "Session not found" });
      const rel = (req.query.path ?? "").replace(/^[/\\]+/, "");
      const target = resolvePreviewFile(session.workspacePath, req.query.path ?? "");
      if (!target) return reply.code(404).send({ error: "File not found" });
      const stat = fs.statSync(target);
      if (stat.isDirectory()) return reply.code(400).send({ error: "Path is a directory" });
      if (BINARY_FS_RE.test(target) || stat.size > 512 * 1024) {
        return { relPath: rel, absPath: target, isBinary: true, size: stat.size, content: "", truncated: false };
      }
      const raw = fs.readFileSync(target, "utf8");
      const maxChars = 120_000;
      return {
        relPath: rel,
        absPath: target,
        isBinary: false,
        size: stat.size,
        content: raw.length > maxChars ? raw.slice(0, maxChars) : raw,
        truncated: raw.length > maxChars,
      };
    }
  );

  app.get<{ Params: { id: string }; Querystring: { path: string } }>(
    "/api/sessions/:id/fs/raw",
    async (req, reply) => {
      const session = orchestrator.getSession(req.params.id);
      const target = session && resolvePreviewFile(session.workspacePath, req.query.path ?? "");
      if (!target) return reply.code(404).send({ error: "File not found" });
      const type = IMAGE_TYPES[path.extname(target).toLowerCase()];
      if (!type) return reply.code(415).send({ error: "Only images can be shown directly" });
      return reply
        .header("content-type", type)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'") // SVG scripts
        .send(fs.createReadStream(target));
    }
  );

  // --- Git status, pull requests, fetch and pull ---
  app.get<{ Params: { id: string } }>("/api/sessions/:id/git", async (req) => ({
    status: await orchestrator.getSessionGitStatus(req.params.id),
  }));

  app.get<{ Params: { id: string } }>("/api/sessions/:id/git/pull-requests", async (req) =>
    orchestrator.listSessionPullRequests(req.params.id)
  );

  app.post<{ Params: { id: string; action: string } }>("/api/sessions/:id/git/:action", async (req, reply) => {
    const { id, action } = req.params;
    if (action !== "fetch" && action !== "pull") return reply.code(404).send({ error: "Unknown Git action" });
    return orchestrator.syncSessionGit(id, action);
  });

  // --- Git Worktrees & Diff/Merge (Phase 3) ---
  app.get<{ Params: { id: string } }>("/api/sessions/:id/worktrees", async (req) => ({
    worktrees: await orchestrator.listSessionWorktrees(req.params.id),
  }));

  app.post<{ Params: { id: string }; Body: { name: string } }>(
    "/api/sessions/:id/worktrees",
    async (req) => ({
      worktree: await orchestrator.createSessionWorktree(req.params.id, req.body.name || "task"),
    })
  );

  app.get<{ Querystring: { path: string } }>("/api/worktrees/diff", async (req) => ({
    diff: await orchestrator.diffWorktree(req.query.path),
  }));

  app.post<{ Params: { id: string }; Body: { worktreePath: string; branch: string } }>(
    "/api/sessions/:id/worktrees/merge",
    async (req) => {
      return orchestrator.mergeSessionWorktree(
        req.params.id,
        req.body.worktreePath,
        req.body.branch
      );
    }
  );

  app.delete<{ Params: { id: string }; Body: { worktreePath: string; branch?: string } }>(
    "/api/sessions/:id/worktrees",
    async (req) => {
      await orchestrator.removeSessionWorktree(
        req.params.id,
        req.body.worktreePath,
        req.body.branch
      );
      return { ok: true };
    }
  );

  // --- WebSocket ---
  app.get("/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
  });

  // The terminal runs real commands, so only the studio page itself may connect (5173: Vite dev server)
  app.get<{ Querystring: { sessionId?: string } }>(
    "/ws/terminal",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const origin = (req.headers.origin ?? "").replace(/^https?:\/\//i, "").toLowerCase();
        const own = (req.headers.host ?? "").toLowerCase();
        if (!origin || ![own, "localhost:5173", "127.0.0.1:5173"].includes(origin)) {
          return reply.code(403).send({ error: "Forbidden origin" });
        }
        if (!orchestrator.getSession(req.query.sessionId ?? "")) {
          return reply.code(404).send({ error: "Session not found" });
        }
      },
    },
    (socket, req) => {
      const session = orchestrator.getSession(req.query.sessionId ?? "");
      if (session) void terminals.attach(path.resolve(session.workspacePath), socket);
    }
  );

  if (options.webDistDir && fs.existsSync(options.webDistDir)) {
    await app.register(fastifyStatic, {
      root: options.webDistDir,
      prefix: "/",
    });
  }

  await app.listen({ port, host });
  console.log(`[RebuttalStudio] Server running at http://${host}:${port}`);
  return { app, orchestrator, url: `http://${host}:${port}` };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("index.js");
if (isMain) {
  startStudioServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
