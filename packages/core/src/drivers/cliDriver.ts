import { spawn } from "node:child_process";
import type { UsageSample } from "@hivemind/shared";
import { resolveCliExecutable } from "./agentDoctor.js";
import type { CliRunContext, DriverResult } from "./types.js";

function buildCliInvocation(ctx: CliRunContext): { command: string; args: string[]; useStdin: boolean } {
  const preset = ctx.agent.cliPreset ?? "custom";
  const prompt = ctx.delta.promptText;

  if (preset === "claude") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    if (ctx.cliSessionId) {
      args.push("--resume", ctx.cliSessionId);
    }
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "claude", args, useStdin: false };
  }

  if (preset === "codex") {
    const args = ["exec", "--json", prompt];
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "codex", args, useStdin: false };
  }

  if (preset === "gemini") {
    const args = ["-p", prompt];
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "gemini", args, useStdin: false };
  }

  if (preset === "qwen") {
    const args = ["-p", prompt];
    if (ctx.agent.cliArgs?.length) args.push(...ctx.agent.cliArgs);
    return { command: ctx.agent.cliCommand || "qwen", args, useStdin: false };
  }

  if (preset === "agy") {
    const args = [...(ctx.agent.cliArgs ?? []), prompt];
    return { command: ctx.agent.cliCommand || "agy", args, useStdin: false };
  }

  // Custom CLI: replace {{prompt}} placeholder or pass via stdin
  const cmd = ctx.agent.cliCommand || "echo";
  const rawArgs = ctx.agent.cliArgs ?? [];
  const hasPlaceholder = rawArgs.some((a) => a.includes("{{prompt}}"));
  const args = hasPlaceholder
    ? rawArgs.map((a) => a.replace(/\{\{prompt\}\}/g, prompt))
    : rawArgs;
  return { command: cmd, args, useStdin: !hasPlaceholder };
}

export async function runCliAgent(ctx: CliRunContext): Promise<DriverResult> {
  const { command: rawCommand, args, useStdin } = buildCliInvocation(ctx);
  const preset = ctx.agent.cliPreset ?? "custom";
  const resolved = await resolveCliExecutable(rawCommand, ctx.agent.cliPreset);
  const command = resolved ?? rawCommand;
  const isExe = process.platform === "win32" && /\.exe$/i.test(command);

  return new Promise<DriverResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ctx.workspacePath,
      shell: process.platform === "win32" && !isExe,
      env: { ...process.env },
    });

    let collectedText = "";
    let stderrBuf = "";
    let lineBuf = "";
    let cliSessionId = ctx.cliSessionId;
    let usage: UsageSample | undefined;

    const handleJsonLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return false;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;

        // Claude Code stream-json format
        if (preset === "claude") {
          if (typeof obj.session_id === "string") {
            cliSessionId = obj.session_id;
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

    child.on("error", (err) => {
      reject(
        new Error(
          `Failed to start CLI "${command}": ${err.message}. Verify it is installed and on PATH.`
        )
      );
    });

    child.on("close", (code) => {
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
      // Fallback approximate token estimate if CLI didn't emit structured usage
      if (!usage) {
        const approxIn = Math.ceil(ctx.delta.promptText.length / 4);
        const approxOut = Math.ceil(collectedText.length / 4);
        usage = { inputTokens: approxIn, outputTokens: approxOut };
      }
      resolve({
        text: collectedText.trim() || "(CLI completed with no text output)",
        usage,
        cliSessionId,
      });
    });

    if (useStdin) {
      child.stdin.write(ctx.delta.promptText);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}
