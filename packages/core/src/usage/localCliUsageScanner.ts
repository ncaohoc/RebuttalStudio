import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliPreset, QuotaWindow } from "@rebuttal/shared";

export interface LocalCliUsageResult {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  requests: number;
  weeklyTokens: number;
  planLabel?: string;
  quotaWindows?: QuotaWindow[];
  lastUpdatedAt?: string;
}

interface FileWithMtime {
  full: string;
  mtimeMs: number;
}

function collectRecentJsonlFiles(rootDir: string, sinceMs: number, out: FileWithMtime[], depth = 0): void {
  if (depth > 4 || !fs.existsSync(rootDir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectRecentJsonlFiles(full, sinceMs, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs >= sinceMs) {
          out.push({ full, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore stat errors
      }
    }
  }
}

function scanClaudeLogs(windowMs: number, weeklyMs: number): LocalCliUsageResult {
  const root = path.join(os.homedir(), ".claude", "projects");
  const files: FileWithMtime[] = [];
  collectRecentJsonlFiles(root, weeklyMs, files);
  // Sort newest first so we never drop recent files
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const res: LocalCliUsageResult = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    requests: 0,
    weeklyTokens: 0,
  };
  const seenMsgIds = new Set<string>();

  for (const { full } of files.slice(0, 60)) {
    try {
      const content = fs.readFileSync(full, "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (!line.includes('"usage"')) continue;
        try {
          const obj = JSON.parse(line) as {
            timestamp?: string;
            message?: {
              id?: string;
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
              };
            };
          };
          const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          if (!Number.isNaN(ts) && ts < weeklyMs) continue;
          const msgId = obj.message?.id;
          if (msgId && seenMsgIds.has(msgId)) continue;
          if (msgId) seenMsgIds.add(msgId);
          const u = obj.message?.usage;
          if (!u) continue;
          const total = (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
          res.weeklyTokens += total;
          if (Number.isNaN(ts) || ts >= windowMs) {
            res.inputTokens += u.input_tokens ?? 0;
            res.outputTokens += u.output_tokens ?? 0;
            res.cacheReadTokens += u.cache_read_input_tokens ?? 0;
            res.requests += 1;
          }
          if (obj.timestamp && (!res.lastUpdatedAt || obj.timestamp > res.lastUpdatedAt)) {
            res.lastUpdatedAt = obj.timestamp;
          }
        } catch {
          // skip
        }
      }
    } catch {
      // skip
    }
  }
  return res;
}

function toIsoReset(val: unknown): string | undefined {
  if (typeof val === "number") {
    return new Date(val > 1e12 ? val : val * 1000).toISOString();
  }
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

function scanCodexLogs(windowMs: number, weeklyMs: number): LocalCliUsageResult {
  const root = path.join(os.homedir(), ".codex", "sessions");
  const files: FileWithMtime[] = [];
  collectRecentJsonlFiles(root, weeklyMs, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const res: LocalCliUsageResult = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    requests: 0,
    weeklyTokens: 0,
  };

  let latestRateTs = "";
  let latestQuotaWindows: QuotaWindow[] | undefined;

  for (const { full } of files.slice(0, 60)) {
    try {
      const content = fs.readFileSync(full, "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (!line.includes("token_count") && !line.includes("turn.completed")) continue;
        try {
          const obj = JSON.parse(line) as {
            timestamp?: string;
            usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
            payload?: {
              info?: {
                last_token_usage?: {
                  input_tokens?: number;
                  output_tokens?: number;
                  cached_input_tokens?: number;
                };
              };
              rate_limits?: {
                plan_type?: string;
                primary?: { used_percent?: number; window_minutes?: number; resets_at?: number | string };
                secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number | string };
              };
            };
          };
          const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          if (!Number.isNaN(ts) && ts < weeklyMs) continue;

          // Extract Codex provider-reported rate_limits (5h + weekly) and plan_type
          const rl = obj.payload?.rate_limits;
          if (rl && (!latestRateTs || (obj.timestamp && obj.timestamp >= latestRateTs))) {
            latestRateTs = obj.timestamp ?? new Date().toISOString();
            if (rl.plan_type) res.planLabel = rl.plan_type;
            const wins: QuotaWindow[] = [];
            for (const entry of [rl.primary, rl.secondary]) {
              if (!entry || typeof entry.used_percent !== "number") continue;
              const mins = entry.window_minutes;
              const kind: QuotaWindow["kind"] =
                mins && mins >= 6000 ? "weekly" : mins && mins <= 360 ? "five_hour" : "other";
              wins.push({
                kind,
                windowMinutes: mins,
                usedPercent: Math.round(entry.used_percent),
                resetsAt: toIsoReset(entry.resets_at),
              });
            }
            if (wins.length > 0) latestQuotaWindows = wins;
          }

          const u = obj.usage ?? obj.payload?.info?.last_token_usage;
          if (!u) continue;
          const total = (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
          res.weeklyTokens += total;
          if (Number.isNaN(ts) || ts >= windowMs) {
            res.inputTokens += u.input_tokens ?? 0;
            res.outputTokens += u.output_tokens ?? 0;
            res.cacheReadTokens += u.cached_input_tokens ?? 0;
            res.requests += 1;
          }
          if (obj.timestamp && (!res.lastUpdatedAt || obj.timestamp > res.lastUpdatedAt)) {
            res.lastUpdatedAt = obj.timestamp;
          }
        } catch {
          // skip
        }
      }
    } catch {
      // skip
    }
  }

  if (latestQuotaWindows) res.quotaWindows = latestQuotaWindows;
  return res;
}

// Short TTL cache (15s) to avoid blocking the event loop on rapid UI refreshes
const scanCache = new Map<string, { at: number; data: LocalCliUsageResult }>();

export function scanLocalCliUsage(preset: CliPreset | undefined, windowHours: number): LocalCliUsageResult {
  if (preset !== "claude" && preset !== "codex") {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0, weeklyTokens: 0 };
  }
  const key = `${preset}:${windowHours}`;
  const cached = scanCache.get(key);
  if (cached && Date.now() - cached.at < 15_000) {
    return cached.data;
  }
  const now = Date.now();
  const windowMs = now - windowHours * 3600 * 1000;
  const weeklyMs = now - 7 * 24 * 3600 * 1000;
  const data = preset === "claude" ? scanClaudeLogs(windowMs, weeklyMs) : scanCodexLogs(windowMs, weeklyMs);
  scanCache.set(key, { at: now, data });
  return data;
}
