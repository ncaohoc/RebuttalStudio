import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type { QuotaWindow, UsageSample } from "@hivemind/shared";
import { resolveCliExecutable } from "./agentDoctor.js";
import type { CliRunContext, DriverResult } from "./types.js";

const SAFE_MODEL_RE = /^[\w.:/@-]+$/;

function sanitizeModelArg(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  return SAFE_MODEL_RE.test(trimmed) ? trimmed : undefined;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => {});
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
}

function buildCliInvocation(ctx: CliRunContext): { command: string; args: string[]; useStdin: boolean } {
  const preset = ctx.agent.cliPreset ?? "custom";
  const safeModel = sanitizeModelArg(ctx.agent.model);

  if (preset === "claude") {
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && /^(low|medium|high)$/.test(ctx.agent.effort)) {
      args.push("--effort", ctx.agent.effort);
    }
    if (ctx.cliSessionId) {
      args.push("--resume", ctx.cliSessionId);
    }
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "claude", args, useStdin: true };
  }

  if (preset === "codex") {
    const args = ["exec", "--json"];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && /^(low|medium|high)$/.test(ctx.agent.effort)) {
      args.push("-c", `model_reasoning_effort=${ctx.agent.effort}`);
    }
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    args.push("-");
    return { command: ctx.agent.cliCommand || "codex", args, useStdin: true };
  }

  if (preset === "gemini") {
    const args: string[] = [];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "gemini", args, useStdin: true };
  }

  if (preset === "qwen") {
    const args: string[] = [];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "qwen", args, useStdin: true };
  }

  if (preset === "agy") {
    // agy.exe (Go flag) requires -p <prompt>; spawned directly with shell: false so multiline/special chars are safe
    const args = ["-p", ctx.delta.promptText];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && /^(low|medium|high)$/.test(ctx.agent.effort)) {
      args.push("--effort", ctx.agent.effort);
    }
    if (ctx.cliSessionId) args.push("--resume", ctx.cliSessionId);
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "agy", args, useStdin: false };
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

  const safeCwd =
    ctx.workspacePath && fs.existsSync(ctx.workspacePath)
      ? ctx.workspacePath
      : os.homedir();

  return new Promise<DriverResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: safeCwd,
      shell: isCmd,
      env: { ...process.env },
    });

    // Prevent EPIPE crash if CLI exits before stdin finishes writing
    child.stdin.on("error", () => {});
    // Prevent multibyte UTF-8 (Vietnamese) corruption across chunk boundaries
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const onAbort = () => {
      killProcessTree(child.pid);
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
      killProcessTree(child.pid);
      reject(new Error(`CLI "${command}" timed out after 10 minutes.`));
    }, 10 * 60_000);

    let collectedText = "";
    let stderrBuf = "";
    let lineBuf = "";
    let cliSessionId = ctx.cliSessionId;
    let usage: UsageSample | undefined;
    let streamError: string | undefined;
    const quotaWindows: QuotaWindow[] = [];

    const handleJsonLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return false;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;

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
            if (obj.is_error === true) {
              streamError = typeof obj.result === "string" ? obj.result : "Claude CLI returned an error.";
            }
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

        if (preset === "codex") {
          if (obj.type === "turn.failed") {
            streamError =
              typeof obj.error === "string"
                ? obj.error
                : (obj.error as { message?: string } | undefined)?.message ?? "Codex turn failed.";
          } else if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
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

    child.stdout.on("data", (str: string) => {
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

    child.stderr.on("data", (str: string) => {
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
      if (streamError) {
        reject(new Error(streamError));
        return;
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
