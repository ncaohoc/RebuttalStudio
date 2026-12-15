const TARGET_KEYS = [
  "file_path", "Path", "path", "TargetFile", "AbsolutePath", "notebook_path",
  "command", "CommandLine", "pattern", "Query", "query", "url", "Url", "dir", "DirectoryPath",
];

const VERBS: Array<[RegExp, string]> = [
  [/bash|command|shell|terminal/, "Running"],
  [/grep|glob|search|find|list/, "Searching"],
  [/write|edit|replace|create|patch/, "Editing"],
  [/read|view|fetch/, "Reading"],
];

/** Short human-readable label for a tool call, e.g. "Reading note.txt". */
export function describeToolUse(toolName: string, args: Record<string, unknown> = {}): string {
  const key = TARGET_KEYS.find((k) => typeof args[k] === "string" && args[k]);
  const raw = key ? String(args[key]).trim().split(/\r?\n/)[0] : "";
  const isPath = key !== undefined && /path|file|dir/i.test(key);
  const target = (isPath ? raw.split(/[\\/]/).filter(Boolean).pop() ?? raw : raw).slice(0, 80);
  const name = toolName.toLowerCase();
  const verb = name.startsWith("mcp__") ? undefined : VERBS.find(([re]) => re.test(name))?.[1];
  return verb && target ? `${verb} ${target}` : `Using ${toolName}`;
}
