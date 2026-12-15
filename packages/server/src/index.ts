import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { HiveOrchestrator } from "@hivemind/core";

interface WsSocket {
  readyState: number;
  send(data: string): void;
  on(event: "close", listener: () => void): void;
}
import type {
  AgentConfig,
  EventVisibility,
  ImportExternalReplyRequest,
  SendMessageRequest,
  ServerWsMessage,
} from "@hivemind/shared";

export interface StartServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  webDistDir?: string;
}

export async function startHiveServer(options: StartServerOptions = {}) {
  const port = options.port ?? Number(process.env.HIVEMIND_PORT ?? 4317);
  const host = options.host ?? "127.0.0.1";
  const dbPath =
    options.dbPath ??
    process.env.HIVEMIND_DB_PATH ??
    path.join(os.homedir(), ".hivemind-studio", "hivemind.db");

  const orchestrator = new HiveOrchestrator(dbPath);
  const app = Fastify({ logger: false });

  await app.register(cors, { origin: true });
  await app.register(websocket);

  const clients = new Set<WsSocket>();
  orchestrator.on("ws", (msg: ServerWsMessage) => {
    const payload = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  });

  app.get("/api/health", async () => ({ ok: true, name: "HiveMindStudio", port }));

  // --- Sessions ---
  app.get("/api/sessions", async () => ({ sessions: orchestrator.listSessions() }));

  app.post<{ Body: { title?: string; workspacePath?: string } }>("/api/sessions", async (req) => {
    const title = req.body?.title?.trim() || `Session ${new Date().toLocaleTimeString()}`;
    const workspacePath = req.body?.workspacePath?.trim() || process.cwd();
    const session = orchestrator.createSession(title, workspacePath);
    return { session };
  });

  app.patch<{ Params: { id: string }; Body: { workspacePath: string } }>(
    "/api/sessions/:id/workspace",
    async (req) => {
      orchestrator.updateSessionWorkspace(req.params.id, req.body.workspacePath);
      return { session: orchestrator.getSession(req.params.id) };
    }
  );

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

  // --- Agents ---
  app.get<{ Querystring: { sessionId?: string } }>("/api/agents", async (req) => ({
    agents: orchestrator.listAgents(),
    states: orchestrator.getAgentStates(req.query.sessionId),
  }));

  app.put<{ Body: AgentConfig }>("/api/agents", async (req) => {
    const agent = orchestrator.upsertAgent(req.body);
    return { agent };
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    orchestrator.deleteAgent(req.params.id);
    return { ok: true };
  });

  // --- Usage, Skills, Locks ---
  app.get<{ Querystring: { sessionId?: string } }>("/api/usage", async (req) => ({
    summaries: orchestrator.getUsageSummaries(req.query.sessionId),
  }));

  app.get<{ Querystring: { sessionId?: string } }>("/api/skills", async (req) => ({
    skills: orchestrator.listSkills(req.query.sessionId),
  }));

  app.get("/api/locks", async () => ({
    locks: orchestrator.listLocks(),
  }));

  // --- WebSocket ---
  app.get("/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
  });

  // Optional static serving for production / Electron
  if (options.webDistDir && fs.existsSync(options.webDistDir)) {
    await app.register(fastifyStatic, {
      root: options.webDistDir,
      prefix: "/",
    });
  }

  await app.listen({ port, host });
  console.log(`[HiveMindStudio] Server running at http://${host}:${port}`);
  return { app, orchestrator, url: `http://${host}:${port}` };
}

// Direct CLI execution
const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("index.js");
if (isMain) {
  startHiveServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
