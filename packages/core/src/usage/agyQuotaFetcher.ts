import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentConfig, QuotaWindow } from "@hivemind/shared";
import { resolveCliExecutable } from "../drivers/agentDoctor.js";

const execFileAsync = promisify(execFile);

interface AgyUsageJson {
  status?: string;
  command?: {
    name?: string;
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
        }>;
      }>;
    };
  };
}

const cache = new Map<string, { at: number; windows: QuotaWindow[] }>();

function parseValidReset(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const ts = Date.parse(raw);
  // agy returns 1970-01-01T00:00:00Z when a bucket is 100% remaining (unused)
  if (Number.isNaN(ts) || ts < 86_400_000 * 365) return undefined;
  return new Date(ts).toISOString();
}

export async function fetchAgyQuota(
  agent: AgentConfig,
  forceRefresh = false
): Promise<QuotaWindow[] | null> {
  if (agent.driver !== "cli" || agent.cliPreset !== "agy") return null;

  const cached = cache.get(agent.id);
  if (!forceRefresh && cached && Date.now() - cached.at < 45_000) {
    return cached.windows;
  }

  const resolved = await resolveCliExecutable(agent.cliCommand || "agy", "agy");
  if (!resolved) return null;

  try {
    const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
    const { stdout } = await execFileAsync(resolved, ["usage", "--json"], {
      shell: isCmd,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });

    const parsed = JSON.parse(stdout.trim()) as AgyUsageJson;
    const groups = parsed.command?.data?.groups ?? [];
    const windows: QuotaWindow[] = [];

    for (const g of groups) {
      const groupShort = (g.name || "Antigravity")
        .replace(/ models$/i, "")
        .replace(/Claude and GPT/i, "Claude & GPT");

      for (const b of g.buckets ?? []) {
        if (typeof b.remaining_fraction !== "number") continue;
        const isWeekly = b.window === "weekly" || /weekly/i.test(b.name ?? "");
        const kind: QuotaWindow["kind"] = isWeekly ? "weekly" : "five_hour";
        const usedPercent = Math.max(0, Math.min(100, Math.round((1 - b.remaining_fraction) * 100)));
        windows.push({
          kind,
          label: `${groupShort} · ${isWeekly ? "Weekly" : "5h"}`,
          windowMinutes: isWeekly ? 10080 : 300,
          usedPercent,
          resetsAt: parseValidReset(b.reset_time),
        });
      }
    }

    if (windows.length > 0) {
      cache.set(agent.id, { at: Date.now(), windows });
      return windows;
    }
    return null;
  } catch {
    return null;
  }
}
