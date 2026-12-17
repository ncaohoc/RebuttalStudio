import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentConfig, EffortLevel, ModelOption } from "@rebuttal/shared";
import { EFFORT_LEVELS } from "../room.js";
import { resolveCliExecutable } from "./agentDoctor.js";

const execFileAsync = promisify(execFile);
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; models: ModelOption[] }>();

const CLAUDE_MODELS: ModelOption[] = [
  { id: "opus", label: "Opus (latest)" },
  { id: "sonnet", label: "Sonnet (latest)" },
  { id: "haiku", label: "Haiku (latest)" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Fable 5.2" },
];

/**
 * `agy models` lists every model once per effort level ("gemini-4-neon-low"). They are merged into one
 * entry, because agy refuses a name with a level together with a different --effort.
 */
export function parseAgyModels(stdout: string): ModelOption[] {
  const models = new Map<string, ModelOption>();
  for (const line of stdout.split(/\r?\n/)) {
    const [, id, label] = line.match(/^([\w.:/@-]+)\t(.+)$/) ?? [];
    if (!id) continue;
    const [, base, effort] = id.match(/^(.+)-(low|medium|high|xhigh|max)$/) ?? [];
    if (!base) {
      models.set(id, { id, label: label.trim(), efforts: [] });
      continue;
    }
    const model = models.get(base) ?? { id: base, label: label.replace(/\s*\([^)]*\)\s*$/, "").trim(), efforts: [] };
    model.efforts!.push(effort as EffortLevel);
    models.set(base, model);
  }
  for (const { efforts } of models.values()) {
    efforts!.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
  }
  return Array.from(models.values());
}

/** Models to suggest for an agent. Empty when its CLI has no list; any name can still be typed. */
export async function listModels(agent: AgentConfig): Promise<ModelOption[]> {
  if (agent.driver !== "cli") return [];
  if (agent.cliPreset === "claude") return CLAUDE_MODELS;
  if (agent.cliPreset !== "agy") return [];
  const command = await resolveCliExecutable(agent.cliCommand || "agy", "agy");
  if (!command) return [];
  const cached = cache.get(command);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.models;
  try {
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const { stdout } = await execFileAsync(shell ? `"${command}"` : command, ["models"], { shell, timeout: 20_000 });
    const models = parseAgyModels(stdout);
    if (models.length > 0) cache.set(command, { at: Date.now(), models });
    return models;
  } catch {
    return [];
  }
}
