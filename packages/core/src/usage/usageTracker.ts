import type { AgentAvailability, AgentConfig, AgentUsageSummary, UsageSample } from "@hivemind/shared";
import type { EventStore } from "../store/eventStore.js";
import { scanLocalCliUsage } from "./localCliUsageScanner.js";

const MODEL_PRICING: Array<{ match: RegExp; inputPer1M: number; outputPer1M: number; cacheReadPer1M: number }> = [
  { match: /claude-3-5-sonnet|claude-3-7-sonnet|claude-sonnet-4/i, inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 },
  { match: /claude-opus-4|claude-3-opus/i, inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5 },
  { match: /claude-3-5-haiku|claude-haiku/i, inputPer1M: 0.8, outputPer1M: 4.0, cacheReadPer1M: 0.08 },
  { match: /gpt-4o-mini/i, inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.075 },
  { match: /gpt-4o|gpt-4\.1|gpt-5/i, inputPer1M: 2.5, outputPer1M: 10.0, cacheReadPer1M: 1.25 },
  { match: /o3-mini|o4-mini/i, inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.55 },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash/i, inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.0375 },
  { match: /gemini-2\.5-pro|gemini-1\.5-pro/i, inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.3125 },
  { match: /qwen3-coder|qwen-plus|qwen2\.5-coder/i, inputPer1M: 0.4, outputPer1M: 1.2, cacheReadPer1M: 0.1 },
  { match: /qwen-max/i, inputPer1M: 1.6, outputPer1M: 6.4, cacheReadPer1M: 0.4 },
  { match: /qwen-turbo/i, inputPer1M: 0.05, outputPer1M: 0.2, cacheReadPer1M: 0.01 },
];

export function estimateCostUsd(model: string | undefined, sample: UsageSample): number {
  if (typeof sample.costUsd === "number" && sample.costUsd > 0) return sample.costUsd;
  if (!model) return 0;
  const pricing = MODEL_PRICING.find((p) => p.match.test(model));
  if (!pricing) return 0;
  const cacheRead = sample.cacheReadTokens ?? 0;
  const uncachedInput = Math.max(0, (sample.inputTokens ?? 0) - cacheRead);
  return (
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (cacheRead / 1_000_000) * pricing.cacheReadPer1M +
    ((sample.outputTokens ?? 0) / 1_000_000) * pricing.outputPer1M
  );
}

export class UsageTracker {
  constructor(private store: EventStore) {}

  record(sessionId: string, agent: AgentConfig, sample: UsageSample): void {
    const costUsd = estimateCostUsd(agent.model, sample);
    this.store.recordUsage(sessionId, agent.id, {
      ...sample,
      costUsd,
    });
  }

  getSummaries(
    agents: AgentConfig[],
    availabilityMap: Map<string, AgentAvailability>,
    currentSessionId?: string
  ): AgentUsageSummary[] {
    return agents.map((agent) => {
      const available = availabilityMap.get(agent.id)?.available ?? false;
      const windowHours = agent.quotaWindowHours ?? (agent.driver === "cli" ? 5 : 24);
      const sinceIso = new Date(Date.now() - windowHours * 3600 * 1000).toISOString();

      const windowRows = this.store.listUsageRows(agent.id, sinceIso);
      const allRows = currentSessionId
        ? this.store.listUsageRows(agent.id).filter((r) => r.sessionId === currentSessionId)
        : [];

      let studioIn = 0;
      let studioOut = 0;
      let studioCacheRead = 0;
      let windowCostUsd = 0;
      let latestRateRemaining: number | undefined;
      let latestRateReset: string | undefined;
      let lastUpdatedAt: string | undefined;

      for (const r of windowRows) {
        studioIn += r.inputTokens;
        studioOut += r.outputTokens;
        studioCacheRead += r.cacheReadTokens;
        windowCostUsd += r.costUsd;
        if (r.rateLimitRemainingTokens !== null) {
          latestRateRemaining = r.rateLimitRemainingTokens;
        }
        if (r.rateLimitResetAt) {
          latestRateReset = r.rateLimitResetAt;
        }
        lastUpdatedAt = r.timestamp;
      }

      // Scan real local CLI logs (e.g. ~/.claude/projects, ~/.codex/sessions) if CLI is available
      const localCli =
        agent.driver === "cli" && available
          ? scanLocalCliUsage(agent.cliPreset, windowHours)
          : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };

      const localCliTokens = localCli.inputTokens + localCli.outputTokens;
      const studioTokens = studioIn + studioOut;

      // Avoid double counting: CLI runs invoked via Studio also appear in local CLI logs,
      // so take the max of local CLI logs vs Studio records for accurate window total.
      const useLocal = localCliTokens > studioTokens;
      const windowInputTokens = useLocal ? localCli.inputTokens : studioIn;
      const windowOutputTokens = useLocal ? localCli.outputTokens : studioOut;
      const windowCacheReadTokens = useLocal ? localCli.cacheReadTokens : studioCacheRead;
      const windowTotalTokens = windowInputTokens + windowOutputTokens;
      const windowRequests = Math.max(windowRows.length, localCli.requests);
      const source: AgentUsageSummary["source"] =
        localCliTokens > 0 && studioTokens > 0
          ? "combined"
          : localCliTokens > 0
          ? "local_cli_logs"
          : "studio";

      if (localCli.lastUpdatedAt && (!lastUpdatedAt || localCli.lastUpdatedAt > lastUpdatedAt)) {
        lastUpdatedAt = localCli.lastUpdatedAt;
      }

      let totalSessionTokens = 0;
      let totalSessionCostUsd = 0;
      for (const r of allRows) {
        totalSessionTokens += r.inputTokens + r.outputTokens;
        totalSessionCostUsd += r.costUsd;
      }

      // Only compute % remaining when agent is available AND user explicitly configured a ceiling
      let remainingPercent: number | undefined;
      if (available) {
        if (agent.quotaCeilingUsd && agent.quotaCeilingUsd > 0) {
          remainingPercent = Math.max(
            0,
            Math.min(100, Math.round((1 - windowCostUsd / agent.quotaCeilingUsd) * 100))
          );
        } else if (agent.quotaCeilingTokens && agent.quotaCeilingTokens > 0) {
          remainingPercent = Math.max(
            0,
            Math.min(100, Math.round((1 - windowTotalTokens / agent.quotaCeilingTokens) * 100))
          );
        }
      }

      return {
        agentId: agent.id,
        agentName: agent.name,
        driver: agent.driver,
        available,
        source,
        windowHours,
        windowInputTokens,
        windowOutputTokens,
        windowCacheReadTokens,
        windowTotalTokens,
        windowCostUsd,
        windowRequests,
        localCliTokens,
        totalSessionTokens,
        totalSessionCostUsd,
        quotaCeilingTokens: agent.quotaCeilingTokens,
        quotaCeilingUsd: agent.quotaCeilingUsd,
        remainingPercent,
        rateLimitRemainingTokens: latestRateRemaining,
        rateLimitResetAt: latestRateReset,
        lastUpdatedAt,
      };
    });
  }
}
