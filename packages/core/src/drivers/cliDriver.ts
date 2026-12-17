import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import spawn from "cross-spawn";
import type { AgentConfig, QuotaWindow, UsageSample } from "@rebuttal/shared";
import { describeToolUse } from "./activity.js";
import { resolveCliExecutable } from "./agentDoctor.js";
import { gitPermissionArgs } from "./gitPermissions.js";
import { EFFORT_LEVELS } from "../room.js";
import type { CliRunContext, DriverResult } from "./types.js";

const SAFE_MODEL_RE = /^[\w.:/@-]+$/;
// agy model names can already contain the level, and it refuses --effort next to those
const MODEL_WITH_EFFORT_RE = /-(low|medium|high|xhigh|max)$/;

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

const PERMISSION_ARGS: Record<string, { readOnly: string[]; edit: string[] }> = {
  claude: {
    readOnly: ["--permission-mode", "manual", "--disallowedTools=Write,Edit,NotebookEdit"],
    edit: ["--permission-mode", "acceptEdits"],
  },
  agy: { readOnly: ["--mode", "plan"], edit: ["--mode", "accept-edits"] },
  codex: { readOnly: ["--sandbox", "read-only"], edit: ["--sandbox", "workspace-write"] },
};

const PERMISSION_FLAG_RE =
  /^(--permission-mode|--mode|--sandbox|-s|--allowed-?tools|--(allow-)?dangerously[\w-]*|--full-auto|--yolo)(=|$)/i;

/** Whether a read-only run is enforced by the CLI itself, rather than only requested in the prompt. */
export function enforcesReadOnly(agent: AgentConfig): boolean {
  return (agent.cliPreset ?? "custom") in PERMISSION_ARGS;
}

/** Permission flags for this run plus the agent's own arguments, which cannot lift a read-only run. */
function permissionAndUserArgs(ctx: CliRunContext): string[] {
  const own = ctx.agent.cliArgs ?? [];
  const flags = PERMISSION_ARGS[ctx.agent.cliPreset ?? "custom"];
  const gitFlags = gitPermissionArgs(ctx.agent, ctx.gitPermission ?? "view", Boolean(ctx.readOnly));
  if (!ctx.readOnly) {
    return [...(own.some((a) => PERMISSION_FLAG_RE.test(a)) ? [] : flags.edit), ...gitFlags, ...own];
  }
  let dropping = false;
  const safe = own.filter((a) => {
    if (a.startsWith("-")) dropping = PERMISSION_FLAG_RE.test(a); // also drops the values that follow
    return !dropping;
  });
  return [...flags.readOnly, ...gitFlags, ...safe];
}

/**
 * Nobody can approve a command or MCP call in a headless agy run: a refused one ends it without an answer.
 * Plan mode also tends to write a plan file instead of replying.
 */
function agyNote(readOnly: boolean): string {
  const look = "`Get-ChildItem`, `git status`, `git log`, `git diff` and `git show`";
  return [
    "[HEADLESS RUN]: A refused shell command or MCP tool call ends your run without an answer.",
    "Use your file tools to view, search and edit files.",
    `The only shell commands allowed are ${look}${readOnly ? "" : ", plus those allowed above"}: run each on its own, without pipes, variables or chaining. Do not call MCP tools or read inside .git.`,
    ...(readOnly ? ["Write your whole answer in your reply, not in a plan or another file."] : []),
  ].join(" ");
}

function buildCliInvocation(ctx: CliRunContext): { command: string; args: string[] } {
  const preset = ctx.agent.cliPreset ?? "custom";
  const safeModel = sanitizeModelArg(ctx.agent.model);

  if (preset === "claude") {
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && EFFORT_LEVELS.includes(ctx.agent.effort)) {
      args.push("--effort", ctx.agent.effort);
    }
    if (ctx.cliSessionId) {
      args.push("--resume", ctx.cliSessionId);
    }
    args.push(...permissionAndUserArgs(ctx));
    return { command: ctx.agent.cliCommand || "claude", args };
  }

  if (preset === "codex") {
    const args = ["exec", "--json"];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && /^(low|medium|high)$/.test(ctx.agent.effort)) {
      args.push("-c", `model_reasoning_effort=${ctx.agent.effort}`);
    }
    args.push(...permissionAndUserArgs(ctx), "-");
    return { command: ctx.agent.cliCommand || "codex", args };
  }

  if (preset === "gemini") {
    const args: string[] = [];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "gemini", args };
  }

  if (preset === "qwen") {
    const args: string[] = [];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "qwen", args };
  }

  if (preset === "agy") {
    // agy runs headless on a piped prompt when -p is omitted. Passing the prompt as an argument
    // fails with ENAMETOOLONG on Windows once it exceeds ~32K characters.
    const args: string[] = ["--output-format", "stream-json"];
    if (safeModel) args.push("--model", safeModel);
    if (ctx.agent.effort && EFFORT_LEVELS.includes(ctx.agent.effort) && !MODEL_WITH_EFFORT_RE.test(safeModel ?? "")) {
      args.push("--effort", ctx.agent.effort);
    }
    if (ctx.cliSessionId) args.push("--resume", ctx.cliSessionId);
    args.push(...permissionAndUserArgs(ctx));
    return { command: ctx.agent.cliCommand || "agy", args };
  }

  const cmd = ctx.agent.cliCommand || "echo";
  const args = (ctx.agent.cliArgs ?? []).filter((a) => !a.includes("{{prompt}}"));
  return { command: cmd, args };
}

export async function runCliAgent(ctx: CliRunContext): Promise<DriverResult> {
  const { command: rawCommand, args } = buildCliInvocation(ctx);
  const preset = ctx.agent.cliPreset ?? "custom";
  const emitsJson = preset === "claude" || preset === "codex" || preset === "agy";
  const resolved = await resolveCliExecutable(rawCommand, ctx.agent.cliPreset);
  const command = resolved ?? rawCommand;

  const safeCwd =
    ctx.workspacePath && fs.existsSync(ctx.workspacePath)
      ? ctx.workspacePath
      : os.homedir();

  return new Promise<DriverResult>((resolve, reject) => {
    // cross-spawn quotes the command and arguments correctly for .cmd/.bat shims on Windows
    const child = spawn(command, args, {
      cwd: safeCwd,
      stdio: "pipe",
      // Gemini CLI refuses to run headless in a folder it has not been told to trust; the user opened this one
      env: { ...process.env, ...(preset === "gemini" ? { GEMINI_CLI_TRUST_WORKSPACE: "true" } : {}) },
    }) as ChildProcessWithoutNullStreams;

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
    let contextWindow: number | undefined;
    const quotaWindows: QuotaWindow[] = [];
    let agyMessage = "";
    let streamedText = false; // the current message already reached the UI piece by piece

    const streamText = (text: string) => {
      if (!streamedText && collectedText) ctx.callbacks.onChunk("\n\n", "text");
      streamedText = true;
      ctx.callbacks.onChunk(text, "text");
    };
    /** Adds a complete message, separated from the one before it. */
    const addMessage = (text: string) => {
      if (!streamedText) streamText(text);
      collectedText += collectedText ? `\n\n${text}` : text;
      streamedText = false;
    };
    const thinking = () => ctx.callbacks.onChunk("", "thinking");

    const handleAgyEvent = (obj: Record<string, unknown>) => {
      const step = obj.step_update as
        | {
            state?: string;
            step_type?: string;
            tool_name?: string;
            tool_info?: { parameters?: Record<string, unknown> };
            text_delta?: string;
            usage?: Record<string, number>;
          }
        | undefined;
      if (step?.step_type === "tool") {
        if (step.state === "ACTIVE" && step.tool_name) {
          ctx.callbacks.onChunk(describeToolUse(step.tool_name, step.tool_info?.parameters), "tool");
        } else {
          thinking();
        }
      } else if (step?.step_type === "agent_response") {
        if (step.text_delta) {
          streamText(step.text_delta);
          agyMessage += step.text_delta;
        }
        if (step.state === "DONE") {
          if (agyMessage.trim()) addMessage(agyMessage.trim());
          agyMessage = "";
          if (step.usage) {
            usage = {
              inputTokens: (usage?.inputTokens ?? 0) + (step.usage.input_tokens ?? 0),
              outputTokens: (usage?.outputTokens ?? 0) + (step.usage.output_tokens ?? 0),
              cacheReadTokens: (usage?.cacheReadTokens ?? 0) + (step.usage.cache_read_tokens ?? 0),
            };
          }
        }
      }
      const final = obj.result as { status?: string; response?: string; error?: unknown } | undefined;
      if (final?.status && final.status !== "SUCCESS") {
        const detail = final.error as string | { message?: string } | undefined;
        streamError =
          (typeof detail === "string" ? detail : detail?.message) ||
          final.response ||
          `Antigravity run ended with status ${final.status}.`;
      } else if (final?.response && !collectedText) {
        addMessage(final.response.trim());
      }
    };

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
          const fromSubagent = Boolean(obj.parent_tool_use_id);
          if (obj.type === "stream_event") {
            const ev = obj.event as {
              content_block?: { type?: string };
              delta?: { type?: string; text?: string };
            };
            if (ev?.content_block?.type === "thinking") thinking();
            if (ev?.delta?.type === "text_delta" && ev.delta.text && !fromSubagent) streamText(ev.delta.text);
          } else if (obj.type === "user") {
            thinking(); // a tool finished and its result went back to the model
          } else if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
            const msg = obj.message as {
              content?: Array<{ type?: string; text?: string; name?: string; input?: Record<string, unknown> }>;
            };
            for (const c of msg.content ?? []) {
              if (c.type === "text" && c.text && !fromSubagent) {
                addMessage(c.text);
              } else if (c.type === "tool_use" && c.name) {
                ctx.callbacks.onChunk(describeToolUse(c.name, c.input), "tool");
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
            // Subagents may run on other models: the main one has read the most
            const models = Object.values(
              (obj.modelUsage ?? {}) as Record<string, Record<"contextWindow" | "cacheReadInputTokens" | "cacheCreationInputTokens", number>>
            );
            const read = (m: (typeof models)[number]) => (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
            contextWindow = models.sort((a, b) => read(b) - read(a))[0]?.contextWindow;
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
          } else if (obj.item && typeof obj.item === "object") {
            const item = obj.item as { type?: string; text?: string; command?: string };
            if (item.type === "agent_message") {
              if (obj.type === "item.completed" && item.text) addMessage(item.text);
            } else if (obj.type === "item.started" && item.type && item.type !== "reasoning") {
              ctx.callbacks.onChunk(describeToolUse(item.type, { command: item.command }), "tool");
            } else {
              thinking();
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

        if (preset === "agy") {
          handleAgyEvent(obj);
          return true;
        }

        return false;
      } catch {
        return false;
      }
    };

    child.stdout.on("data", (str: string) => {
      if (emitsJson) {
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
        ctx.callbacks.onChunk(stripVTControlCharacters(str), "text");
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
      if (lineBuf.trim() && (emitsJson)) {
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
        reject(new Error(`CLI "${command}" exited with code ${code}: ${stripVTControlCharacters(stderrBuf).trim()}`));
        return;
      }
      if (preset === "agy" && !collectedText.trim()) {
        const refused = /permission|auto-denied/i.test(stderrBuf);
        reject(
          new Error(
            refused
              ? "Antigravity stopped without an answer because it tried to run a command it has no permission for. Ask again, or allow the command in Antigravity's settings."
              : "Antigravity finished without an answer. Ask again."
          )
        );
        return;
      }
      if (!usage) {
        usage = {
          inputTokens: Math.ceil(ctx.delta.promptText.length / 4),
          outputTokens: Math.ceil(collectedText.length / 4),
        };
      }
      resolve({
        text: stripVTControlCharacters(collectedText).trim() || "(CLI completed with no text output)",
        usage,
        cliSessionId,
        quotaWindows: quotaWindows.length > 0 ? quotaWindows : undefined,
        contextWindow,
      });
    });

    child.stdin.end(
      preset === "agy" ? `${ctx.delta.promptText}\n\n${agyNote(Boolean(ctx.readOnly))}` : ctx.delta.promptText
    );
  });
}
