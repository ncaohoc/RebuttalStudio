import type { UsageSample } from "@hivemind/shared";
import { describeToolUse } from "./activity.js";
import { WORKSPACE_TOOLS, executeWorkspaceTool, type ToolDefinition } from "../capabilities/tools.js";
import type { ApiRunContext, DriverResult } from "./types.js";

function resolveApiKey(agent: ApiRunContext["agent"]): string {
  if (agent.apiKey?.trim()) return agent.apiKey.trim();
  if (agent.apiKeyEnv && process.env[agent.apiKeyEnv]) {
    return process.env[agent.apiKeyEnv]!.trim();
  }
  switch (agent.provider) {
    case "anthropic":
      return process.env.ANTHROPIC_API_KEY ?? "";
    case "openai":
      return process.env.OPENAI_API_KEY ?? "";
    case "gemini":
      return process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
    default:
      return process.env.OPENAI_API_KEY ?? "";
  }
}

function normalizeResetHeader(raw: string | null): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  // Parse OpenAI relative durations like "6m0s", "1h2m3s", "450ms"
  let totalMs = 0;
  const regex = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(trimmed)) !== null) {
    const val = Number(m[1]);
    const unit = m[2];
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "h") totalMs += val * 3_600_000;
  }
  return totalMs > 0 ? new Date(Date.now() + totalMs).toISOString() : undefined;
}

function parseRateLimitHeaders(headers: Headers): Partial<UsageSample> {
  const remTokens =
    headers.get("anthropic-ratelimit-tokens-remaining") ??
    headers.get("x-ratelimit-remaining-tokens");
  const remReqs =
    headers.get("anthropic-ratelimit-requests-remaining") ??
    headers.get("x-ratelimit-remaining-requests");
  const resetRaw =
    headers.get("anthropic-ratelimit-tokens-reset") ??
    headers.get("x-ratelimit-reset-tokens") ??
    headers.get("x-ratelimit-reset-requests");

  return {
    rateLimitRemainingTokens: remTokens ? Number(remTokens) : undefined,
    rateLimitRemainingRequests: remReqs ? Number(remReqs) : undefined,
    rateLimitResetAt: normalizeResetHeader(resetRaw),
  };
}

const READ_ONLY_TOOLS = new Set(["read_file", "list_files"]);

function getAllToolDefs(ctx: ApiRunContext): ToolDefinition[] {
  if (ctx.readOnly) return WORKSPACE_TOOLS.filter((t) => READ_ONLY_TOOLS.has(t.name));
  const mcpTools: ToolDefinition[] = (ctx.mcpHost?.listAllTools() ?? []).map((t) => ({
    name: t.qualifiedName,
    description: `[MCP:${t.serverName}] ${t.description}`,
    parameters: t.inputSchema,
  }));
  return [...WORKSPACE_TOOLS, ...mcpTools];
}

async function runToolWithGate(
  ctx: ApiRunContext,
  toolName: string,
  args: Record<string, unknown>
): Promise<{ output: string; filesChanged?: string[] }> {
  if (ctx.readOnly && !READ_ONLY_TOOLS.has(toolName)) {
    return { output: `Error: "${toolName}" is not available in a read-only run.` };
  }
  if (ctx.approvalGate) {
    const approved = await ctx.approvalGate.requestApproval({
      sessionId: ctx.sessionId,
      agentId: ctx.agent.id,
      agentName: ctx.agent.name,
      toolName,
      args,
      signal: ctx.signal,
    });
    if (ctx.signal?.aborted) throw new Error("Agent run stopped by user.");
    if (!approved) {
      return { output: `REJECTED BY USER: Execution of "${toolName}" was denied.` };
    }
  }

  if (toolName.startsWith("mcp__") && ctx.mcpHost) {
    const output = await ctx.mcpHost.callQualifiedTool(toolName, args);
    return { output };
  }

  return executeWorkspaceTool({
    toolName,
    args,
    workspacePath: ctx.workspacePath,
    agentId: ctx.agent.id,
    agentName: ctx.agent.name,
    lockManager: ctx.lockManager,
    assignedScopes: ctx.scopes,
    attachedPaths: ctx.attachedPaths,
  });
}

async function runAnthropic(ctx: ApiRunContext, apiKey: string): Promise<DriverResult> {
  const baseUrl = (ctx.agent.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const model = ctx.agent.model || "claude-sonnet-4-20250514";

  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = ctx.compiled.messages.map(
    (m) => ({ role: m.role, content: m.content })
  );

  const tools = getAllToolDefs(ctx).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  let finalText = "";
  const totalUsage: UsageSample = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const filesChanged: string[] = [];

  for (let step = 0; step < 6; step++) {
    ctx.callbacks.onChunk("", "thinking");
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      signal: ctx.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        system: [
          {
            type: "text",
            text: ctx.compiled.systemPrompt,
            cache_control: { type: "ephemeral" },
          },
        ],
        tools,
        messages,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${errText}`);
    }

    const rate = parseRateLimitHeaders(res.headers);
    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };

    totalUsage.inputTokens += data.usage?.input_tokens ?? 0;
    totalUsage.outputTokens += data.usage?.output_tokens ?? 0;
    totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens ?? 0) + (data.usage?.cache_read_input_tokens ?? 0);
    totalUsage.cacheWriteTokens = (totalUsage.cacheWriteTokens ?? 0) + (data.usage?.cache_creation_input_tokens ?? 0);
    if (rate.rateLimitRemainingTokens !== undefined) {
      totalUsage.rateLimitRemainingTokens = rate.rateLimitRemainingTokens;
    }
    if (rate.rateLimitResetAt) totalUsage.rateLimitResetAt = rate.rateLimitResetAt;

    const toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) {
        finalText += block.text;
        ctx.callbacks.onChunk(block.text, "text");
      } else if (block.type === "tool_use" && block.id && block.name) {
        toolUses.push({ id: block.id, name: block.name, input: block.input ?? {} });
      }
    }

    if (toolUses.length === 0) break;

    messages.push({ role: "assistant", content: data.content });
    const toolResults: Array<{ type: "tool_result"; tool_use_id: string; content: string }> = [];

    for (const tu of toolUses) {
      ctx.callbacks.onChunk(describeToolUse(tu.name, tu.input), "tool");
      const result = await runToolWithGate(ctx, tu.name, tu.input);
      if (result.filesChanged) filesChanged.push(...result.filesChanged);
      ctx.callbacks.onToolEvent?.({
        toolName: tu.name,
        args: tu.input,
        output: result.output,
        filesChanged: result.filesChanged,
      });
      toolResults.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: result.output,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  return { text: finalText.trim(), usage: totalUsage, filesChanged };
}

async function runOpenAiCompatible(ctx: ApiRunContext, apiKey: string): Promise<DriverResult> {
  const baseUrl = (ctx.agent.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = ctx.agent.model || "gpt-4o-mini";

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: ctx.compiled.systemPrompt },
    ...ctx.compiled.messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  const tools = getAllToolDefs(ctx).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  let finalText = "";
  const totalUsage: UsageSample = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const filesChanged: string[] = [];

  for (let step = 0; step < 6; step++) {
    ctx.callbacks.onChunk("", "thinking");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: ctx.signal,
      headers,
      body: JSON.stringify({ model, messages, tools }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI-compatible API error (${res.status}): ${errText}`);
    }

    const rate = parseRateLimitHeaders(res.headers);
    const data = (await res.json()) as {
      choices: Array<{
        message: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    totalUsage.inputTokens += data.usage?.prompt_tokens ?? 0;
    totalUsage.outputTokens += data.usage?.completion_tokens ?? 0;
    totalUsage.cacheReadTokens =
      (totalUsage.cacheReadTokens ?? 0) + (data.usage?.prompt_tokens_details?.cached_tokens ?? 0);
    if (rate.rateLimitRemainingTokens !== undefined) {
      totalUsage.rateLimitRemainingTokens = rate.rateLimitRemainingTokens;
    }
    if (rate.rateLimitResetAt) totalUsage.rateLimitResetAt = rate.rateLimitResetAt;

    const msg = data.choices?.[0]?.message;
    if (!msg) break;

    if (msg.content) {
      finalText += msg.content;
      ctx.callbacks.onChunk(msg.content, "text");
    }

    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) break;

    messages.push(msg as unknown as Record<string, unknown>);
    for (const tc of toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}");
      } catch {
        args = {};
      }
      ctx.callbacks.onChunk(describeToolUse(tc.function.name, args), "tool");
      const result = await runToolWithGate(ctx, tc.function.name, args);
      if (result.filesChanged) filesChanged.push(...result.filesChanged);
      ctx.callbacks.onToolEvent?.({
        toolName: tc.function.name,
        args,
        output: result.output,
        filesChanged: result.filesChanged,
      });
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: result.output,
      });
    }
  }

  return { text: finalText.trim(), usage: totalUsage, filesChanged };
}

async function runGeminiApi(ctx: ApiRunContext, apiKey: string): Promise<DriverResult> {
  const model = ctx.agent.model || "gemini-2.5-flash";
  const baseUrl = (
    ctx.agent.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");

  const contents = ctx.compiled.messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const res = await fetch(`${baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    signal: ctx.signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: ctx.compiled.systemPrompt }] },
      contents,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  };

  const text =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("") ?? "";
  if (text) ctx.callbacks.onChunk(text, "text");

  return {
    text: text.trim(),
    usage: {
      inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      cacheReadTokens: data.usageMetadata?.cachedContentTokenCount ?? 0,
    },
  };
}

export async function runApiAgent(ctx: ApiRunContext): Promise<DriverResult> {
  const apiKey = resolveApiKey(ctx.agent);
  const provider = ctx.agent.provider ?? "openai-compatible";

  if (!apiKey && provider !== "openai-compatible") {
    throw new Error(
      `Missing API key for ${ctx.agent.name} (${provider}). Configure apiKey in Agent Roster or set environment variable.`
    );
  }

  if (provider === "anthropic") return runAnthropic(ctx, apiKey);
  if (provider === "gemini") return runGeminiApi(ctx, apiKey);
  return runOpenAiCompatible(ctx, apiKey);
}
