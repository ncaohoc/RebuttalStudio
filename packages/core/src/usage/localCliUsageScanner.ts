import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliPreset } from "@hivemind/shared";

export interface LocalCliUsageResult {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  requests: number;
  lastUpdatedAt?: string;
}

function collectRecentJsonlFiles(rootDir: string, sinceMs: number, out: string[], depth = 0): void {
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
          out.push(full);
        }
      } catch {
        // ignore stat errors
      }
    }
  }
}

function scanClaudeLogs(sinceMs: number): LocalCliUsageResult {
  const root = path.join(os.homedir(), ".claude", "projects");
  const files: string[] = [];
  collectRecentJsonlFiles(root, sinceMs, files);

  const res: LocalCliUsageResult = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };
  const seenMsgIds = new Set<string>();

  for (const file of files.slice(0, 60)) {
    try {
      const content = fs.readFileSync(file, "utf8");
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
          if (!Number.isNaN(ts) && ts < sinceMs) continue;
          const msgId = obj.message?.id;
          if (msgId && seenMsgIds.has(msgId)) continue;
          if (msgId) seenMsgIds.add(msgId);
          const u = obj.message?.usage;
          if (!u) continue;
          res.inputTokens += u.input_tokens ?? 0;
          res.outputTokens += u.output_tokens ?? 0;
          res.cacheReadTokens += u.cache_read_input_tokens ?? 0;
          res.requests += 1;
          if (obj.timestamp && (!res.lastUpdatedAt || obj.timestamp > res.lastUpdatedAt)) {
            res.lastUpdatedAt = obj.timestamp;
          }
        } catch {
          // skip invalid line
        }
      }
    } catch {
      // skip unreadable file
    }
  }
  return res;
}

function scanCodexLogs(sinceMs: number): LocalCliUsageResult {
  const root = path.join(os.homedir(), ".codex", "sessions");
  const files: string[] = [];
  collectRecentJsonlFiles(root, sinceMs, files);

  const res: LocalCliUsageResult = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };

  for (const file of files.slice(0, 60)) {
    try {
      const content = fs.readFileSync(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (!line.includes("token_count") && !line.includes("turn.completed")) continue;
        try {
          const obj = JSON.parse(line) as {
            timestamp?: string;
            type?: string;
            usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
            payload?: {
              info?: {
                last_token_usage?: {
                  input_tokens?: number;
                  output_tokens?: number;
                  cached_input_tokens?: number;
                };
              };
            };
          };
          const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          if (!Number.isNaN(ts) && ts < sinceMs) continue;
          const u = obj.usage ?? obj.payload?.info?.last_token_usage;
          if (!u) continue;
          res.inputTokens += u.input_tokens ?? 0;
          res.outputTokens += u.output_tokens ?? 0;
          res.cacheReadTokens += u.cached_input_tokens ?? 0;
          res.requests += 1;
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

export function scanLocalCliUsage(preset: CliPreset | undefined, windowHours: number): LocalCliUsageResult {
  const sinceMs = Date.now() - windowHours * 3600 * 1000;
  if (preset === "claude") return scanClaudeLogs(sinceMs);
  if (preset === "codex") return scanCodexLogs(sinceMs);
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };
}
