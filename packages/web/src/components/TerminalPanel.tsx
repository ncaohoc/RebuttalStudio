import React, { useEffect, useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createWsUrl } from "../api";

interface Props {
  sessionId: string;
  folder: string;
  theme: "dark" | "light";
  onClose: () => void;
}

const THEMES = {
  dark: { background: "#090d16", foreground: "#e2e8f0", cursor: "#f59e0b", selectionBackground: "#334155" },
  // PowerShell colours are chosen for dark backgrounds, so the light theme needs darker versions
  light: {
    background: "#ffffff",
    foreground: "#0f172a",
    cursor: "#b45309",
    selectionBackground: "#bae6fd",
    yellow: "#a16207",
    brightYellow: "#a16207",
    brightCyan: "#0e7490",
    brightGreen: "#15803d",
    white: "#475569",
    brightWhite: "#0f172a",
    brightBlack: "#64748b",
  },
};

const MIN_HEIGHT = 120;

/** A real shell in the project folder. Closing the panel leaves it running. */
export const TerminalPanel: React.FC<Props> = ({ sessionId, folder, theme, onClose }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const sendRef = useRef<(msg: object) => void>(() => {});
  const [height, setHeight] = useState(260);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal({
      fontFamily: "Consolas, 'Cascadia Mono', Menlo, monospace",
      fontSize: 13,
      cursorBlink: true,
      minimumContrastRatio: 4.5,
      theme: THEMES[theme],
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    terminalRef.current = terminal;
    setEnded(false);

    const url = new URL(createWsUrl());
    url.pathname = "/ws/terminal";
    url.searchParams.set("sessionId", sessionId);
    const ws = new WebSocket(url);
    const send = (msg: object) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    sendRef.current = send;
    const resize = () => {
      fit.fit();
      send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
    };
    ws.onopen = () => {
      resize();
      terminal.focus();
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data) as { type: "output"; data: string } | { type: "exit"; code: number };
      if (msg.type === "output") terminal.write(msg.data);
      else setEnded(true);
    };
    ws.onclose = () => setEnded(true);
    terminal.onData((data) => send({ type: "input", data }));

    const observer = new ResizeObserver(resize);
    observer.observe(host);
    return () => {
      observer.disconnect();
      ws.onclose = null;
      ws.close();
      terminal.dispose();
      terminalRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = THEMES[theme];
  }, [theme]);

  const clamp = (value: number) => Math.min(Math.max(value, MIN_HEIGHT), window.innerHeight * 0.7);

  const startDrag = (e: React.PointerEvent) => {
    const startY = e.clientY;
    const startHeight = height;
    const move = (ev: PointerEvent) => setHeight(clamp(startHeight + startY - ev.clientY));
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    e.preventDefault();
  };

  return (
    <section className="terminal-panel" style={{ height }} aria-label="Terminal">
      <div
        className="terminal-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal"
        tabIndex={0}
        onPointerDown={startDrag}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp") setHeight((h) => clamp(h + 24));
          if (e.key === "ArrowDown") setHeight((h) => clamp(h - 24));
        }}
      />
      <header>
        <strong>Terminal</strong>
        <span className="muted" title={folder}>
          {folder}
        </span>
        {ended && <span className="muted">Shell ended</span>}
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          title="Stop this shell and start a new one"
          onClick={() => {
            terminalRef.current?.reset();
            sendRef.current({ type: "restart" });
            setEnded(false);
            terminalRef.current?.focus();
          }}
        >
          <RotateCcw size={12} /> Restart
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          aria-label="Hide terminal"
          title="Hide the terminal. Running commands continue."
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </header>
      <div ref={hostRef} className="terminal-host" />
    </section>
  );
};

export default TerminalPanel;
