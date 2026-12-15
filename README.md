# HiveMindStudio

<p align="center">
  <img src="packages/web/public/logo.svg" alt="HiveMindStudio Logo" width="84" />
</p>

**HiveMindStudio** is a local-first **Multi-Agent Studio** built on a **Blackboard Architecture (Single Source of Truth)** so multiple AI agents from different providers (**Claude Code, Codex CLI, Gemini CLI, Qwen Code CLI, Antigravity CLI, OpenAI, Anthropic, Ollama...**) share a unified conversation & workspace context **without routing chat history through MCP**.

## Key Features (Phase 1 MVP)

- **Shared Context without MCP**:
  - **SQLite Canonical Event Store** (`node:sqlite`, zero native C++ build dependencies) + `.hivemind/thread.md` workspace projection.
  - **Context Compiler** for API agents (Role Mapping `[Peer]: ...`, thinking/tool sanitization, frozen prompt prefix for KV cache stability).
  - **Delta Injection** for CLI harnesses (`claude`, `codex`, `gemini`, `agy`, custom CLI) — tracks `lastSeenSeqId` per agent and injects only new events.
- **Smart 3-Tier Parallel Execution**:
  - **Tier 1 (Read-Parallel)**: Multiple agents read/analyze concurrently.
  - **Tier 2 (File & Scope Lock)**: Run agents in parallel on the **same workspace** when tasks don't overlap (e.g. `@claude [src/api/**] ... @codex [src/ui/**] ...`).
  - **Tier 3 (Git Worktree)**: Planned for Phase 3 when parallel agents modify overlapping files.
- **Embedded Gemini Web Side-Panel (Zero API Cost)**:
  - Electron `WebContentsView` mounts `https://gemini.google.com` directly inside the right panel with persistent Google login (`persist:gemini-web`).
  - **1-click "Send Context → Gemini Web"** & **"Import Reply"** with `private` (0 token leak to Claude/Codex/Agy) or `shared` visibility.
- **Usage & Remaining Quota Tracker**:
  - Tracks API tokens, cache reads, cost USD, and provider rate-limit headers.
  - Tracks CLI rolling-window token usage (e.g. 5h / 24h) with configurable Quota Ceilings showing `% left` directly in the top bar and Agent Roster.
- **Skills (`SKILL.md`) Discovery**:
  - Automatically discovers skills from `.hivemind/skills`, `~/.hivemind/skills`, `~/.claude/skills`, and `~/.gemini/config/skills`.

## Architecture

```text
packages/
├── shared/   # CanonicalEvent, AgentConfig, UsageStats, WS types
├── core/     # EventStore (node:sqlite), ContextCompiler, LockManager, UsageTracker, API & CLI Drivers
├── server/   # Local Fastify HTTP + WebSocket daemon (127.0.0.1:4317)
├── web/      # React + Vite Studio UI
└── desktop/  # Electron Desktop App with embedded Gemini WebContentsView
```

## Quick Start

> Requires **Node.js >= 22** (uses built-in `node:sqlite`).

```bash
npm install
npm run build
npm run start:desktop
```

Or run web + server in browser mode:

```bash
npm run build
npm run dev:server
# In another terminal:
npm run dev:web
```

Run the tests (builds shared, core and server first):

```bash
npm test
```

## Roadmap

- [x] **Phase 1**: Monorepo, SQLite Event Store, Context Compiler + Delta Injection, Hybrid CLI + API Drivers, Parallel Scope Locks, Usage Tracker, Electron Desktop Shell with Embedded Gemini Web.
- [x] **Phase 2**: Agent Doctor (auto-detect installed CLIs & API keys, lock unavailable checkboxes), Shared MCP Host (`stdio` JSON-RPC + `mcp.json`), Interactive Approval Gate (`ask`/`auto`), Local CLI Usage Log Scanner (`~/.claude/projects`, `~/.codex/sessions`).
- [x] **Phase 3**: Parallel Git Worktrees + Diff/Merge UI, Context Compaction (`checkpoint_summary`), Electron Windows packaging config (`package:win`).
