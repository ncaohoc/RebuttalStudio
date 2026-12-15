import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";

export interface TerminalSocket {
  readyState: number;
  send(data: string): void;
  on(event: "message", listener: (data: { toString(): string }) => void): void;
  on(event: "close", listener: () => void): void;
}

interface Terminal {
  pty: IPty;
  buffer: string; // recent output, replayed when the panel is opened again
  sockets: Set<TerminalSocket>;
}

type ClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "restart" };

const MAX_BUFFER = 200_000;

function defaultShell(): string {
  if (process.platform !== "win32") return process.env.SHELL || "/bin/sh";
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** One interactive shell per workspace folder. It keeps running while the panel is closed. */
export class TerminalManager {
  private terminals = new Map<string, Terminal>();
  private sizes = new Map<string, { cols: number; rows: number }>();

  async attach(workspacePath: string, socket: TerminalSocket): Promise<void> {
    const queued: ClientMessage[] = [];
    let ready = false;
    const handle = async (msg: ClientMessage) => {
      if (msg.type === "restart") {
        const sockets = this.terminals.get(workspacePath)?.sockets ?? new Set([socket]);
        this.kill(workspacePath);
        (await this.start(workspacePath)).sockets = sockets;
        return;
      }
      const terminal = this.terminals.get(workspacePath);
      if (msg.type === "input") terminal?.pty.write(String(msg.data));
      if (msg.type === "resize" && msg.cols > 0 && msg.rows > 0) {
        const size = { cols: Math.floor(msg.cols), rows: Math.floor(msg.rows) };
        this.sizes.set(workspacePath, size);
        terminal?.pty.resize(size.cols, size.rows);
      }
    };
    const fail = (err: unknown) =>
      this.send(socket, {
        type: "output",
        data: `\r\nTerminal error: ${err instanceof Error ? err.message : String(err)}\r\n`,
      });

    // Messages are handled one at a time, so input sent right after "restart" reaches the new shell
    let chain = Promise.resolve();
    const enqueue = (msg: ClientMessage) => {
      chain = chain.then(() => handle(msg)).catch(fail);
    };
    socket.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as ClientMessage;
        if (ready) enqueue(msg);
        else queued.push(msg);
      } catch {
        // ignore malformed messages
      }
    });
    socket.on("close", () => this.terminals.get(workspacePath)?.sockets.delete(socket));

    try {
      const terminal = this.terminals.get(workspacePath) ?? (await this.start(workspacePath));
      terminal.sockets.add(socket);
      if (terminal.buffer) this.send(socket, { type: "output", data: terminal.buffer });
    } catch (err) {
      fail(err);
    }
    ready = true;
    queued.forEach(enqueue);
  }

  kill(workspacePath: string): void {
    const terminal = this.terminals.get(workspacePath);
    if (!terminal) return;
    this.terminals.delete(workspacePath);
    try {
      terminal.pty.kill();
    } catch {
      // already exited
    }
  }

  killAll(): void {
    for (const key of Array.from(this.terminals.keys())) this.kill(key);
  }

  private send(socket: TerminalSocket, msg: { type: "output"; data: string } | { type: "exit"; code: number }) {
    if (socket.readyState === 1) socket.send(JSON.stringify(msg));
  }

  private async start(workspacePath: string): Promise<Terminal> {
    const { spawn } = await import("node-pty");
    const running = this.terminals.get(workspacePath); // started by another window meanwhile
    if (running) return running;
    const pty = spawn(defaultShell(), process.platform === "win32" ? ["-NoLogo"] : [], {
      name: "xterm-256color",
      ...(this.sizes.get(workspacePath) ?? { cols: 100, rows: 24 }),
      cwd: fs.existsSync(workspacePath) ? workspacePath : os.homedir(),
      env: process.env as Record<string, string>,
      useConptyDll: process.platform === "win32", // the bundled version shuts down cleanly
    });
    const terminal: Terminal = { pty, buffer: "", sockets: new Set() };
    pty.onData((data) => {
      terminal.buffer = (terminal.buffer + data).slice(-MAX_BUFFER);
      if (this.terminals.get(workspacePath) !== terminal) return; // replaced by a restart
      for (const socket of terminal.sockets) this.send(socket, { type: "output", data });
    });
    pty.onExit(({ exitCode }) => {
      if (this.terminals.get(workspacePath) !== terminal) return;
      this.terminals.delete(workspacePath);
      for (const socket of terminal.sockets) this.send(socket, { type: "exit", code: exitCode });
    });
    this.terminals.set(workspacePath, terminal);
    return terminal;
  }
}
