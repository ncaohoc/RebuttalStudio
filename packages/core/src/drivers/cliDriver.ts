import { spawn } from "node:child_process";
import type { QuotaWindow, UsageSample } from "@hivemind/shared";
import { resolveCliExecutable } from "./agentDoctor.js";
import type { CliRunContext, DriverResult } from "./types.js";

/**
 * Fix P0 #2: Always pass prompts via stdin (never unescaped CLI args through cmd.exe shell)
 * so `<hivemind_shared_context_delta>`, `&`, quotes, and multiline prompts work safely on Windows
 * without cmd.exe syntax errors or command injection.
 */
function buildCliInvocation(ctx: CliRunContext): { command: string; args: string[]; useStdin: boolean } {
  const preset = ctx.agent.cliPreset ?? "custom";

  if (preset === "claude") {
    // Claude Code reads prompt cleanly from stdin when -p is passed with no positional prompt
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (ctx.agent.model?.trim()) args.push("--model", ctx.agent.model.trim());
    if (ctx.agent.effort?.trim()) args.push("--effort", ctx.agent.effort.trim());
    if (ctx.cliSessionId) {
      args.push("--resume", ctx.cliSessionId);
    }
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "claude", args, useStdin: true };
  }

  if (preset === "codex") {
    // Codex exec reads prompt from stdin with `-`
    const args = ["exec", "--json"];
    if (ctx.agent.model?.trim()) args.push("--model", ctx.agent.model.trim());
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    args.push("-");
    return { command: ctx.agent.cliCommand || "codex", args, useStdin: true };
  }

  if (preset === "gemini") {
    const args = ["-p", ""];
    if (ctx.agent.model?.trim()) args.push("--model", ctx.agent.model.trim());
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "gemini", args, useStdin: true };
  }

  if (preset === "qwen") {
    const args = ["-p", ""];
    if (ctx.agent.model?.trim()) args.push("--model", ctx.agent.model.trim());
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "qwen", args, useStdin: true };
  }

  if (preset === "agy") {
    const args = [...(ctx.agent.cliArgs ?? [])];
    return { command: ctx.agent.cliCommand || "agy", args, useStdin: true };
  }

  const cmd = ctx.agent.cliCommand || "echo";
  const args = (ctx.agent.cliArgs ?? []).filter((a) => !a.includes("{{prompt}}"));
  return { command: cmd, args, useStdin: true };
}

export async function runCliAgent(ctx: CliRunContext): Promise<DriverResult> {
  const { command: rawCommand, args, useStdin } = buildCliInvocation(ctx);
  const preset = ctx.agent.cliPreset ?? "custom";
  const resolved = await resolveCliExecutable(rawCommand, ctx.agent.cliPreset);
  const command = resolved ?? rawCommand;
  const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);

  return new Promise<DriverResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ctx.workspacePath,
      // Only invoke shell for .cmd/.bat shims; args contain NO user prompt text (sent via stdin!)
      shell: isCmd,
      env: { ...process.env },
    });

    // Support Stop / AbortSignal + safety timeout (10 minutes)
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error("Agent run stopped by user."));
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`CLI "${command}" timed out after 10 minutes.`));
    }, 10 * 60_000);

    let collectedText = "";
    let stderrBuf = "";
    let lineBuf = "";
    let cliSessionId = ctx.cliSessionId;
    let usage: UsageSample | undefined;
    const quotaWindows: QuotaWindow[] = [];

    const handleJsonLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return false;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;

        // Claude Code stream-json format (including rate_limit_event!)
        if (preset === "claude") {
          if (typeof obj.session_id === "string") {
            cliSessionId = obj.session_id;
          }
          if (obj.type === "rate_limit_event") {
            const info = (obj.rate_limit_info ?? obj) as {
              resetsAt?: number | string;
              resets_at?: number | string;
              utilization?: number;
              rateLimitType?: string;
            };
            const rawReset = info.resetsAt ?? info.resets_at;
            const resetsAt =
              typeof rawReset === "number"
                ? new Date(rawReset > 1e12 ? rawReset : rawReset * 1000).toISOString()
                : typeof rawReset === "string"
                ? rawReset
                : undefined;
            const usedPercent =
              typeof info.utilization === "number"
                ? Math.round(info.utilization <= 1 ? info.utilization * 100 : info.utilization)
                : undefined;
            const kind: QuotaWindow["kind"] =
              info.rateLimitType && /week|seven/i.test(info.rateLimitType) ? "weekly" : "five_hour";
            quotaWindows.push({
              kind,
              windowMinutes: kind === "weekly" ? 10080 : 300,
              usedPercent,
              resetsAt,
            });
            return true;
          }
          if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
            const msg = obj.message as { content?: Array<{ type?: string; text?: string }> };
            for (const c of msg.content ?? []) {
              if (c.type === "text" && c.text) {
                collectedText += c.text;
                ctx.callbacks.onChunk(c.text, "text");
              }
            }
          } else if (obj.type === "result") {
            if (typeof obj.result === "string" && !collectedText) {
              collectedText = obj.result;
              ctx.callbacks.onChunk(obj.result, "text");
            }
            const u = obj.usage as Record<string, number> | undefined;
            usage = {
              inputTokens: u?.input_tokens ?? 0,
              outputTokens: u?.output_tokens ?? 0,
              cacheReadTokens: u?.cache_read_input_tokens ?? 0,
              cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
              costUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : undefined,
            };
          }
          return true;
        }

        // Codex exec --json format
        if (preset === "codex") {
          if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
            const item = obj.item as { type?: string; text?: string };
            if (item.type === "agent_message" && item.text) {
              collectedText += item.text;
              ctx.callbacks.onChunk(item.text, "text");
            }
          } else if (obj.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
            const u = obj.usage as Record<string, number>;
            usage = {
              inputTokens: u.input_tokens ?? 0,
              outputTokens: u.output_tokens ?? 0,
              cacheReadTokens: u.cached_input_tokens ?? 0,
            };
          }
          return true;
        }

        return false;
      } catch {
        return false;
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      if (preset === "claude" || preset === "codex") {
        lineBuf += str;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const l of lines) {
          if (!handleJsonLine(l) && l.trim()) {
            collectedText += `${l}\n`;
            ctx.callbacks.onChunk(`${l}\n`, "text");
          }
        }
      } else {
        collectedText += str;
        ctx.callbacks.onChunk(str, "text");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      stderrBuf += str;
      ctx.callbacks.onChunk(str, "stderr");
    });

    const cleanup = () => {
      clearTimeout(timeout);
      if (ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      cleanup();
      reject(
        new Error(
          `Failed to start CLI "${command}": ${err.message}. Verify it is installed and on PATH.`
        )
      );
    });

    child.on("close", (code) => {
      cleanup();
      if (ctx.signal?.aborted) return;
      if (lineBuf.trim() && (preset === "claude" || preset === "codex")) {
        if (!handleJsonLine(lineBuf)) {
          collectedText += lineBuf;
          ctx.callbacks.onChunk(lineBuf, "text");
        }
      }
      if (code !== 0 && !collectedText.trim()) {
        reject(new Error(`CLI "${command}" exited with code ${code}: ${stderrBuf.trim()}`));
        return;
      }
      if (!usage) {
        usage = {
          inputTokens: Math.ceil(ctx.delta.promptText.length / 4),
          outputTokens: Math.ceil(collectedText.length / 4),
        };
      }
      resolve({
        text: collectedText.trim() || "(CLI completed with no text output)",
        usage,
        cliSessionId,
        quotaWindows: quotaWindows.length > 0 ? quotaWindows : undefined,
      });
    });

    if (useStdin) {
      child.stdin.write(ctx.delta.promptText);
    }
    child.stdin.end();
  });
}
