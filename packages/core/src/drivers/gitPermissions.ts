import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentConfig, GitPermission } from "@rebuttal/shared";

const VIEW = ["git status", "git log", "git diff", "git show", "git remote -v", "git rev-parse"];
const VIEW_PRS = ["gh pr view", "gh pr list", "gh pr status", "gh pr checks", "gh pr diff"];
const SYNC = ["git fetch", "git pull", "git switch", "git checkout -b", "git add", "git commit", "git merge --abort"];
const FULL = ["git push", "gh pr create"];

// Arguments refused even when the command is allowed. Git accepts shortened long options, so these are
// the shortest prefixes: forcing, deleting or overwriting refs, discarding edits, running other programs.
const REFUSED: Record<string, string[]> = {
  "git push": ["-f", "-uf", "-d", "--f", "--de", "--m", "--pr", "--rec", "--e", "+", ":"],
  "git fetch": ["-f", "--fo", "--up", "+"],
  "git pull": ["-f", "--fo", "--up", "+"],
  "git switch": ["-f", "-C", "--fo", "--dis"],
  "git checkout": ["-f", "-B", "--fo"],
  "git diff": ["--ou", "--ext"],
  "git log": ["--ou", "--ext"],
  "git show": ["--ou", "--ext"],
};

/** The Git permission this run really gets; "view" when the CLI offers no way to allow Git alone. */
export function effectiveGitPermission(
  agent: AgentConfig,
  level: GitPermission,
  readOnly: boolean
): GitPermission {
  if (agent.cliPreset === "claude") return level;
  // In a read-only run Antigravity may look at Git state (see agyArgs) but not change it
  if (agent.cliPreset === "agy" && !readOnly && !agent.cliArgs?.some((a) => /^--settings(=|$)/.test(a))) return level;
  return "view";
}

function claudeArgs(commands: string[]): string[] {
  const forShells = (rules: string[]) => rules.flatMap((r) => [`Bash(${r})`, `PowerShell(${r})`]).join(",");
  const refused = Object.entries(REFUSED).flatMap(([command, args]) =>
    args
      .flatMap((a) => (/^[+:]/.test(a) ? [a, `"${a}`, `'${a}`] : [a]))
      // A rule ending in ":*" would be read as a literal prefix, hence the second star
      .map((a) => `${command}* ${a}${a.endsWith(":") ? "**" : "*"}`)
  );
  return [
    `--allowedTools=${forShells(commands.map((c) => `${c}:*`))}`,
    `--disallowedTools=${forShells(refused)}`,
  ];
}

// One plain or quoted argument without anything a shell would expand, chain or redirect
const SMART_QUOTES = "‘-‟";
const PLAIN_ARG = [
  `"[^"$\`\\\\${SMART_QUOTES}]*"`,
  `'[^'${SMART_QUOTES}]*'`,
  `[^\\s;&|<>$\`(){}"'@${SMART_QUOTES}]+`,
].join("|");

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regular expressions of the allowed and refused command lines, for CLIs that match whole commands. */
export function gitCommandPatterns(level: GitPermission): { allow: string[]; deny: string[] } {
  if (level === "view") return { allow: [], deny: [] };
  return {
    allow: allowedCommands(level).map((c) => `^${escapeRegex(c)}( +(${PLAIN_ARG}))*$`),
    deny: Object.entries(REFUSED).map(
      ([command, args]) => `^${command}[\\s\\S]* ["']?(${args.map(escapeRegex).join("|")})[\\s\\S]*$`
    ),
  };
}

const LIST_COMMANDS = ["Get-ChildItem", "ls", "dir"];
// A quoted Windows path, whose backslashes never escape the closing quote (agy has no regex lookahead)
const QUOTED_PATH = `"[^"$\`\\\\${SMART_QUOTES}]*(\\\\[^"$\`\\\\${SMART_QUOTES}]+)*"`;

/**
 * Commands that only look, for every Antigravity run. Headless runs end without an answer on the first
 * refused command, and agy likes to start by listing the folder.
 */
export function lookCommandPatterns(): { allow: string[]; deny: string[] } {
  return {
    allow: [
      ...LIST_COMMANDS.map((c) => `^${c}( +(${QUOTED_PATH}|${PLAIN_ARG}))*$`),
      ...VIEW.map((c) => `^${escapeRegex(c)}( +(${PLAIN_ARG}))*$`),
    ],
    deny: [
      ...gitCommandPatterns("sync").deny,
      // A network path would send the user's Windows sign-in to that server
      `^(${LIST_COMMANDS.join("|")}) [\\s\\S]*[\\\\/]{2}[\\s\\S]*$`,
    ],
  };
}

function allowedCommands(level: GitPermission): string[] {
  return [...VIEW, ...VIEW_PRS, ...SYNC, ...(level === "full" ? FULL : [])];
}

/** The user's own saved Antigravity rules, which the session settings would otherwise replace. */
function savedAgyRules(): Record<string, string[]> {
  try {
    const file = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).permissions ?? {};
  } catch {
    return {};
  }
}

function agyArgs(level: GitPermission): string[] {
  const git = gitCommandPatterns(level);
  const look = lookCommandPatterns();
  const allow = [...new Set([...look.allow, ...git.allow])];
  const deny = [...new Set([...look.deny, ...git.deny])];
  const saved = savedAgyRules();
  // Without a sandbox (always so on Windows) agy checks commands as "unsandboxed"
  const rules = (patterns: string[]) =>
    patterns.flatMap((p) => [`command(regex:${p})`, `unsandboxed(regex:${p})`]);
  const permissions = {
    ...saved,
    allow: [...(saved.allow ?? []), ...rules(allow)],
    deny: [...(saved.deny ?? []), ...rules(deny)],
  };
  return ["--settings", JSON.stringify({ permissions })];
}

/** CLI flags that let this run use Git without asking; for "view" only agy needs any, to look around. */
export function gitPermissionArgs(agent: AgentConfig, level: GitPermission, readOnly: boolean): string[] {
  const effective = effectiveGitPermission(agent, level, readOnly);
  if (agent.cliPreset === "agy") {
    // The user's own --settings would be replaced
    return agent.cliArgs?.some((a) => /^--settings(=|$)/.test(a)) ? [] : agyArgs(effective);
  }
  if (effective === "view") return [];
  return claudeArgs(allowedCommands(effective));
}

/** Tells the agent what it may do with Git, so it neither guesses nor suggests a setting that does not help. */
export function describeGitPermission(
  agent: AgentConfig,
  level: GitPermission,
  readOnly: boolean
): string {
  const effective = effectiveGitPermission(agent, level, readOnly);
  if (effective === "view") {
    const hint =
      agent.cliPreset === "claude"
        ? `set the "Git" button under the message box to "Pull & commit" or "Full"`
        : agent.cliPreset === "agy"
        ? `switch to "Auto-approve" and set the "Git" button under the message box to "Pull & commit" or "Full"`
        : "run the command in the built-in terminal";
    return `[GIT]: Only reading Git state is allowed by default. If another Git command is refused, tell the user to ${hint}; to pull, they can also press Pull in the Git tab.`;
  }
  const allowed =
    effective === "full"
      ? "fetch, pull, create or switch branches, add, commit, push, and open pull requests with `gh pr create`"
      : "fetch, pull, create or switch branches, add and commit, but not push or open pull requests";
  return `[GIT]: The user allows you to ${allowed}. Do so only when the task asks for it. Run each Git command on its own, without chaining or a leading "cd". Force pushes, deleting remote branches, hard resets and merging pull requests are not allowed.`;
}
