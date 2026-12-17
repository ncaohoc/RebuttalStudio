# RebuttalStudio

<p align="center">
  <img src="packages/web/public/logo.png" alt="RebuttalStudio Logo" width="156" /><br />
  <em>"OBJECTION!!" — Put Claude, Antigravity, Codex, Gemini &amp; Qwen in the same room so they review, roast, and refine each other's work before it touches your repo.</em>
</p>

**RebuttalStudio** is a local-first **Multi-Agent Studio** built on a **Blackboard Architecture (Single Source of Truth)** so multiple AI agents from different providers (**Claude Code, Codex CLI, Gemini CLI, Qwen Code CLI, Antigravity CLI, OpenAI, Anthropic, Ollama...**) share a unified conversation & workspace context **without routing chat history through MCP**.

![A room with three members: Gemini and Opus answer in their own Git worktrees, and Opus asks the user to choose an option (sample project, staged replies and quotas)](docs/group-chat.png)

## Key features

- **One group chat for all agents.** Mention `@claude`, `@agy` or `@codex` and they answer in the same conversation. Each agent shows whether it is thinking, working (and on what) or replying, with the elapsed time.
- **Debate.** Call two or more agents, such as `@claude @codex tabs or spaces?`, and they each give an opinion, answer each other's arguments in turn, and then the lead (or the first agent called) writes a conclusion. Files are not changed during a debate. It takes more runs than parallel answers: 5 instead of 2 for two agents. Use the **Debate** button to turn it off, and **More** to choose 1 to 3 rebuttal rounds. Messages with file scopes, private messages and **Worktrees on** never start a debate. If nobody is named, one agent answers; the studio then offers to add `@all`. An agent whose turn fails is tried once more, and if it has to leave, the room shows why.
- **Shared context without MCP.** A SQLite event store (`node:sqlite`) is the single source of truth. CLI agents receive only the messages they have not seen yet, and attachments are sent in full only once. API agents get the full role-mapped history.
- **Parallel work without overwrites.** Give agents separate scopes (`@claude [src/api/**] ... @codex [src/ui/**] ...`). When two or more CLI agents may edit at the same time, each gets its own Git worktree; review and merge the results in the Git tab. The studio warns you when files outside an agent's scope change.
- **Files and images in the chat.** Files an agent creates or edits appear under its message. Click one to view it without leaving the app.
- **Built-in terminal.** Open a shell in the project folder next to the chat. It keeps running while the panel is hidden, and stops when you quit the app.
- **Rooms with their own members.** Every chat is a room. Add the agents you want, the same one several times if you like (two Opus, one Gemini 4 Neon...), each with its own model, effort, role, files and meme avatar. Choose the default members when you open a new project, then change them per room in the **Members** tab.
- **A lead that splits the work.** A message that names nobody goes to the lead, which gives each member the part that fits its role. Members get only their own part instead of the whole chat, so they do not spend tokens on the same work. Use `@opus-1` to ask one member, or `@all` for everyone.
- **Usage and quotas.** Tokens, cost, and how much is left of the 5-hour and weekly limits of Claude Code and Antigravity.
- **Context limit.** When a conversation reaches about 100k tokens, an agent in the room (the lead, if there is one) summarizes it, and all agents continue from the summary. Your messages stay in the chat. Change the limit with the slider under **More**, turn it off, or summarize right away. The slider goes up to 80% of what the agent in the room with the smallest context can read: about 256k tokens for Antigravity, and what Claude Code reports for its model. The size is an estimate of the chat itself, without the files and instructions each agent loads on its own.

  ![A summarized conversation, with the context limit slider open under More (sample project, staged replies and quotas)](docs/context-limit.png)

- **Agents can ask you.** When an agent needs your decision, its reply ends with a form: pick an option or type your own answer. The answer goes back to that agent, which then continues. Agents do not ask during debates or delegated tasks.
- **Gemini Web panel.** `gemini.google.com` inside the app with your own login. Send context to it and import replies as shared or private.
- **Skills and MCP.** Finds `SKILL.md` files in `.rebuttal/skills`, `~/.rebuttal/skills`, `~/.claude/skills` and `~/.gemini/config/skills`, and offers shared MCP tools to API agents.

## What agents may change

The button under the message box controls this. It returns to **Ask first** each time the app starts.

| Mode | CLI agents | API agents |
| --- | --- | --- |
| **Ask first** (default) | Read-only: they describe changes instead of making them | Each write or command waits for your approval |
| **Auto-approve** | May edit files in the project | Run without asking |

Limits to know about:

- In Auto-approve, Claude Code and Antigravity can edit files, but their own settings may still refuse shell commands. Allow Git with the **Git** button (below); run other commands in the built-in terminal.
- Read-only is enforced for Claude Code, Antigravity and Codex. The Codex flags have not been tested against a real Codex CLI yet. Gemini CLI, Qwen Code and custom CLIs are only *asked* not to edit, in debates too, and the studio warns you if files change anyway.

- Antigravity runs without anyone to approve its commands, so a command it has no permission for ends that run. The studio lets it list folders and look at Git state in every mode, and tells you when a run still ends this way.
- Gemini CLI is told to trust the folder you open, because it otherwise refuses to run there. It then also loads that project's own `.gemini` settings, so only use `@gemini` in projects you trust.

### Git and pull requests

The **Git** button next to it lets agents run Git commands without asking. It returns to **View only** each time the app starts.

| Level | Agents may |
| --- | --- |
| **View only** (default) | Look at Git state |
| **Pull & commit** | Also fetch, pull, create or switch branches, and commit |
| **Full** | Also push and open pull requests |

- Works with Claude Code (also in Ask first) and with Antigravity in Auto-approve. Other CLIs do not get Git permission from this button.
- No level includes force pushes, deleting remote branches, hard resets or merging pull requests. These rules guard against mistakes; they are not a sandbox.
- An agent in its own worktree pulls into that worktree, not your project folder.
- The Git tab shows your branch, how far it is behind or ahead, uncommitted files, and the 30 newest pull requests with their state and CI result. **Pull** there is fast-forward only. Pull requests need [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

## Install on Windows

Build the installer, then run it:

```bash
npm install
npm run package:win
```

The result is `packages/desktop/release/RebuttalStudio-Setup-<version>.exe`. It installs for the current user, and the installed app needs neither Node.js nor a command line. The installer is not code-signed, so Windows SmartScreen may show a warning: choose **More info**, then **Run anyway**.

The agents themselves (Claude Code, Antigravity, Codex...) must be installed and signed in separately. The studio detects the ones you have. Your conversations are stored in `~/.rebuttal-studio`.

## Run from source

> Requires **Node.js >= 22** (uses built-in `node:sqlite`).

```bash
npm install
npm run build
npm run start:desktop
```

If Electron reports that it "failed to install correctly", run `node node_modules/electron/install.js`.

Or run the server and the web UI in a browser:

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

## Architecture

```text
packages/
├── shared/   # CanonicalEvent, AgentConfig, UsageStats, WS types
├── core/     # EventStore (node:sqlite), ContextCompiler, LockManager, UsageTracker, API & CLI Drivers
├── server/   # Local Fastify HTTP + WebSocket daemon (127.0.0.1:4317)
├── web/      # React + Vite Studio UI
└── desktop/  # Electron Desktop App with embedded Gemini WebContentsView
```

## Roadmap

- [x] **Phase 1**: Monorepo, SQLite Event Store, Context Compiler + Delta Injection, Hybrid CLI + API Drivers, Parallel Scope Locks, Usage Tracker, Electron Desktop Shell with Embedded Gemini Web.
- [x] **Phase 2**: Agent Doctor (auto-detect installed CLIs & API keys, lock unavailable checkboxes), Shared MCP Host (`stdio` JSON-RPC + `mcp.json`), Interactive Approval Gate (`ask`/`auto`), Local CLI Usage Log Scanner (`~/.claude/projects`, `~/.codex/sessions`).
- [x] **Phase 3**: Parallel Git Worktrees + Diff/Merge UI, Context Compaction (`checkpoint_summary`), Electron Windows packaging config (`package:win`).
- [x] **0.2**: Group chat with live agent status, file and image previews, built-in terminal, read-only mode for CLI agents, automatic worktrees, Windows installer.
- [x] **0.3**: Debates between agents, new name (RebuttalStudio) and logo.
- [x] **0.4**: Rooms with their own members, agents that ask you through a form, Git permission and pull request status.
- [x] **0.5**: Context limit with automatic summaries, remaining quota of Claude Code.

## License

The source code is released under the [MIT License](LICENSE).

The license does **not** cover the logo: `packages/web/public/logo.png` and `packages/desktop/build/icon.png`. It is based on characters from Capcom's *Ace Attorney* series, which belong to Capcom, so no rights to it are granted here. If you redistribute or fork this project, replace it with your own artwork.

RebuttalStudio is a free, fan-made project. It is not affiliated with, endorsed by or sponsored by Capcom.
