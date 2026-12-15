export function usageColor(percent: number | undefined): string {
  if (percent === undefined) return "var(--text-1)";
  return percent < 70 ? "var(--emerald)" : percent < 90 ? "var(--amber)" : "var(--rose)";
}

export function formatResetCountdown(resetsAt: string | undefined, nowMs: number): string {
  if (!resetsAt) return "";
  const target = Date.parse(resetsAt);
  if (Number.isNaN(target)) return "";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "Reset elapsed, awaiting update";
  const totalMin = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const clock = new Date(target).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (days > 0) {
    const weekday = new Date(target).toLocaleDateString("en-US", { weekday: "short" });
    return `Resets ${weekday}, ${clock}`;
  }
  return `Resets in ${hours > 0 ? `${hours}h ` : ""}${mins}m (${clock})`;
}
