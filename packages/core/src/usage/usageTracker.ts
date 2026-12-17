import type {
  AccountQuota,
  AgentAvailability,
  AgentConfig,
  AgentUsageSummary,
  QuotaWindow,
  UsageSample,
} from "@rebuttal/shared";
import type { EventStore } from "../store/eventStore.js";
import { scanLocalCliUsage } from "./localCliUsageScanner.js";

const MODEL_PRICING: Array<{
  match: RegExp;
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M?: number;
  inputIncludesCache: boolean;
}> = [
  { match: /claude-3-5-sonnet|claude-3-7-sonnet|claude-sonnet-4/i, inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75, inputIncludesCache: false },
  { match: /claude-opus-4|claude-opus-5|claude-3-opus/i, inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75, inputIncludesCache: false },
  { match: /claude-3-5-haiku|claude-haiku/i, inputPer1M: 0.8, outputPer1M: 4.0, cacheReadPer1M: 0.08, cacheWritePer1M: 1.0, inputIncludesCache: false },
  { match: /gpt-4o-mini/i, inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.075, inputIncludesCache: true },
  { match: /gpt-4o|gpt-4\.1|gpt-5/i, inputPer1M: 2.5, outputPer1M: 10.0, cacheReadPer1M: 1.25, inputIncludesCache: true },
  { match: /o3-mini|o4-mini/i, inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.55, inputIncludesCache: true },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash/i, inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.0375, inputIncludesCache: true },
  { match: /gemini-2\.5-pro|gemini-1\.5-pro/i, inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.3125, inputIncludesCache: true },
  { match: /qwen3-coder|qwen-plus|qwen2\.5-coder/i, inputPer1M: 0.4, outputPer1M: 1.2, cacheReadPer1M: 0.1, inputIncludesCache: true },
  { match: /qwen-max/i, inputPer1M: 1.6, outputPer1M: 6.4, cacheReadPer1M: 0.4, inputIncludesCache: true },
  { match: /qwen-turbo/i, inputPer1M: 0.05, outputPer1M: 0.2, cacheReadPer1M: 0.01, inputIncludesCache: true },
];

export function estimateCostUsd(model: string | undefined, sample: UsageSample): number | null {
  if (typeof sample.costUsd === "number" && sample.costUsd > 0) return sample.costUsd;
  if (!model) return null;
  const pricing = MODEL_PRICING.find((p) => p.match.test(model));
  if (!pricing) return null;
  const cacheRead = sample.cacheReadTokens ?? 0;
  const cacheWrite = sample.cacheWriteTokens ?? 0;
  const uncachedInput = pricing.inputIncludesCache
    ? Math.max(0, (sample.inputTokens ?? 0) - cacheRead)
    : sample.inputTokens ?? 0;
  return (
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (cacheRead / 1_000_000) * pricing.cacheReadPer1M +
    (cacheWrite / 1_000_000) * (pricing.cacheWritePer1M ?? pricing.inputPer1M) +
    ((sample.outputTokens ?? 0) / 1_000_000) * pricing.outputPer1M
  );
}

export class UsageTracker {
  constructor(private store: EventStore) {}

  record(sessionId: string, agent: AgentConfig, sample: UsageSample): void {
    const costUsd = estimateCostUsd(agent.model, sample);
    this.store.recordUsage(sessionId, agent.id, {
      ...sample,
      costUsd: costUsd ?? 0,
    });
  }

  saveProviderQuota(agentId: string, windows: QuotaWindow[], planLabel?: string): void {
    const existing = this.store.getQuotaSnapshot(agentId);
    const merged = new Map<string, QuotaWindow>();
    const keyOf = (w: QuotaWindow) => w.label || w.kind;
    for (const w of existing?.windows ?? []) merged.set(keyOf(w), w);
    for (const w of windows) {
      const known = merged.get(keyOf(w));
      // Claude Code often reports only the reset time during a run: keep the percentage until that window is over
      const usedPercent =
        w.usedPercent ?? (known?.resetsAt && Date.parse(known.resetsAt) > Date.now() ? known.usedPercent : undefined);
      merged.set(keyOf(w), { ...w, usedPercent });
    }
    this.store.saveQuotaSnapshot({
      agentId,
      planLabel: planLabel ?? existing?.planLabel,
      windows: Array.from(merged.values()),
      source: "provider",
      observedAt: new Date().toISOString(),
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
      const weeklyIso = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

      const windowRows = this.store.listUsageRows(agent.id, sinceIso);
      const weeklyRows = this.store.listUsageRows(agent.id, weeklyIso);
      const allRows = currentSessionId
        ? this.store.listUsageRows(agent.id).filter((r) => r.sessionId === currentSessionId)
        : [];

      let studioIn = 0;
      let studioOut = 0;
      let studioCacheRead = 0;
      let windowCostSum = 0;
      let hasCostData = false;
      let latestRateRemaining: number | undefined;
      let latestRateReset: string | undefined;
      let lastUpdatedAt: string | undefined;

      for (const r of windowRows) {
        studioIn += r.inputTokens;
        studioOut += r.outputTokens;
        studioCacheRead += r.cacheReadTokens;
        if (r.costUsd > 0) {
          windowCostSum += r.costUsd;
          hasCostData = true;
        }
        if (r.rateLimitRemainingTokens !== null) latestRateRemaining = r.rateLimitRemainingTokens;
        if (r.rateLimitResetAt) latestRateReset = r.rateLimitResetAt;
        lastUpdatedAt = r.timestamp;
      }

      const studioWeeklyTokens = weeklyRows.reduce((acc, r) => acc + r.inputTokens + r.outputTokens, 0);

      const localCli =
        agent.driver === "cli" && available
          ? scanLocalCliUsage(agent.cliPreset, windowHours)
          : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0, weeklyTokens: 0 };

      if (localCli.quotaWindows?.length) {
        this.saveProviderQuota(agent.id, localCli.quotaWindows, localCli.planLabel);
      }

      const localCliTokens = localCli.inputTokens + localCli.outputTokens;
      const studioTokens = studioIn + studioOut;
      const useLocal = localCliTokens > studioTokens;
      const windowInputTokens = useLocal ? localCli.inputTokens : studioIn;
      const windowOutputTokens = useLocal ? localCli.outputTokens : studioOut;
      const windowCacheReadTokens = useLocal ? localCli.cacheReadTokens : studioCacheRead;
      const windowTotalTokens = windowInputTokens + windowOutputTokens;
      const weeklyTokens = Math.max(studioWeeklyTokens, localCli.weeklyTokens);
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
      let totalSessionCostSum = 0;
      let hasSessionCost = false;
      for (const r of allRows) {
        totalSessionTokens += r.inputTokens + r.outputTokens;
        if (r.costUsd > 0) {
          totalSessionCostSum += r.costUsd;
          hasSessionCost = true;
        }
      }

      // Build AccountQuota from persisted provider snapshot OR manual ceiling estimate
      const persistedQuota = this.store.getQuotaSnapshot(agent.id);
      const planLabel = agent.planLabel || persistedQuota?.planLabel || localCli.planLabel;
      let quota: AccountQuota | undefined = persistedQuota
        ? { ...persistedQuota, planLabel }
        : undefined;

      let usedPercent: number | undefined;
      if (available) {
        if (quota?.windows.length) {
          const pcts = quota.windows
            .map((w) => w.usedPercent)
            .filter((v): v is number => typeof v === "number");
          if (pcts.length > 0) usedPercent = Math.max(...pcts);
        } else if (agent.quotaCeilingUsd && agent.quotaCeilingUsd > 0) {
          usedPercent = Math.min(100, Math.round((windowCostSum / agent.quotaCeilingUsd) * 100));
          quota = {
            agentId: agent.id,
            planLabel,
            windows: [{ kind: windowHours <= 6 ? "five_hour" : "other", windowMinutes: windowHours * 60, usedPercent }],
            source: "manual_estimate",
            observedAt: lastUpdatedAt,
          };
        } else if (agent.quotaCeilingTokens && agent.quotaCeilingTokens > 0) {
          usedPercent = Math.min(100, Math.round((windowTotalTokens / agent.quotaCeilingTokens) * 100));
          quota = {
            agentId: agent.id,
            planLabel,
            windows: [{ kind: windowHours <= 6 ? "five_hour" : "other", windowMinutes: windowHours * 60, usedPercent }],
            source: "manual_estimate",
            observedAt: lastUpdatedAt,
          };
        }
      }

      const remainingPercent =
        usedPercent !== undefined ? Math.max(0, Math.min(100, 100 - usedPercent)) : undefined;

      return {
        agentId: agent.id,
        agentName: agent.name,
        driver: agent.driver,
        available,
        source,
        planLabel,
        quota,
        windowHours,
        windowInputTokens,
        windowOutputTokens,
        windowCacheReadTokens,
        windowTotalTokens,
        windowCostUsd: hasCostData ? windowCostSum : null,
        windowRequests,
        localCliTokens,
        weeklyTokens,
        totalSessionTokens,
        totalSessionCostUsd: hasSessionCost ? totalSessionCostSum : null,
        quotaCeilingTokens: agent.quotaCeilingTokens,
        quotaCeilingUsd: agent.quotaCeilingUsd,
        usedPercent,
        remainingPercent,
        rateLimitRemainingTokens: latestRateRemaining,
        rateLimitResetAt: latestRateReset,
        lastUpdatedAt,
      };
    });
  }
}
