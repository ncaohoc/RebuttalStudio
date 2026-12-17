import os from "node:os";
import spawn from "cross-spawn";
import type { AgentConfig, QuotaWindow } from "@rebuttal/shared";
import { resolveCliExecutable } from "../drivers/agentDoctor.js";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Reads "Dec 18, 12:10am" or "3pm", which Claude Code writes in this computer's time zone. */
function parseReset(text: string, now: Date): string | undefined {
  const m = /(?:([a-z]{3})[a-z]* (\d{1,2})(?:,| at)? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text);
  if (!m) return undefined;
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : now.getMonth();
  if (month < 0) return undefined;
  const at = new Date(now.getFullYear(), month, m[2] ? Number(m[2]) : now.getDate(), hour, Number(m[4] ?? 0));
  // No year is given, so a date long past is in the next one; without a date, it is the next such time
  if (m[1] && at.getTime() < now.getTime() - 180 * 86_400_000) at.setFullYear(at.getFullYear() + 1);
  else if (!m[1] && at <= now) at.setDate(at.getDate() + 1);
  return at.toISOString();
}

/** Reads lines such as "Current week (all models): 36% used · resets Dec 22, 1am (Asia/Ho_Chi_Minh)". */
export function parseClaudeUsage(text: string, now = new Date()): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const m of text.matchAll(/^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(.*)$/gim)) {
    const weekly = m[1].toLowerCase() === "week";
    const model = m[2] && !/all models/i.test(m[2]) ? m[2] : undefined;
    windows.push({
      kind: weekly ? "weekly" : "five_hour",
      label: model && `Weekly · ${model}`,
      windowMinutes: weekly ? 10080 : 300,
      usedPercent: Math.round(Number(m[3])),
      resetsAt: parseReset(m[4], now),
    });
  }
  return windows;
}

const MAX_AGE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; windows: QuotaWindow[] }>();

/** Asks Claude Code for the plan limits with its own /usage command, which uses no tokens. */
export async function fetchClaudeQuota(agent: AgentConfig, forceRefresh = false): Promise<QuotaWindow[] | null> {
  const cached = cache.get(agent.id);
  if (!forceRefresh && cached && Date.now() - cached.at < MAX_AGE_MS) return cached.windows;
  const command = await resolveCliExecutable(agent.cliCommand || "claude", "claude");
  if (!command) return null;

  const stdout = await new Promise<string>((resolve) => {
    let out = "";
    const args = ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config"];
    // Without the user's settings, so their hooks and plugins do not run for a lookup
    const child = spawn(command, [...args, "--setting-sources", "local"], {
      cwd: os.homedir(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
      windowsHide: true,
    });
    child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
  });
  try {
    const windows = parseClaudeUsage(String((JSON.parse(stdout) as { result?: string }).result ?? ""));
    if (windows.length === 0) return null; // e.g. an API key, which has no plan limits
    cache.set(agent.id, { at: Date.now(), windows });
    return windows;
  } catch {
    return null;
  }
}
