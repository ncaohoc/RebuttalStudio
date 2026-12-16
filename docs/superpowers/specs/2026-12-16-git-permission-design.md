# Git permission and Git status

**Why:** an agent asked to pull could not: Ask first is read-only, and Auto-approve only lets CLIs edit files, so Git commands were refused either way.

**Approaches:** (1) include Git in Auto-approve: one button fewer, but allowing edits would also allow pushes; (2) a separate Git permission: chosen, so pushing stays a deliberate choice.

**Decided**
- Three levels: View only (default, restored at each start), Pull & commit, Full (push, open pull requests). Debates are always View only.
- Never granted: force push, deleting remote branches, hard reset, merging pull requests.
- The Git tab shows branch, ahead/behind, uncommitted files, Fetch, fast-forward-only Pull, and pull requests with state and CI, read through `gh`.

**How it is enforced**
- Claude Code: allow and deny rules per command, for both its Bash and PowerShell tools. Independent of Ask first.
- Antigravity: session-only `--settings` with regular expressions matching the whole command line; plain prefixes were refused in tests. Only in Auto-approve, because its plan mode runs no commands.
- Codex, Gemini, Qwen, custom: not supported. API agents keep asking through the approval gate.

**Non-goals:** Git hosts other than GitHub, merging or reviewing pull requests in the app, approving single CLI commands in the app.
