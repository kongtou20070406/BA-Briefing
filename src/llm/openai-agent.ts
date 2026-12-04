// 浏览器端 BYOK（自备 Token / API）多步 Agent Loop 助手。
// 直接对接任意 OpenAI Chat Completions 兼容接口（OpenAI / DeepSeek / OpenRouter / 硅基流动 / 本地 Ollama 等），
// 密钥仅存放在当前浏览器的 localStorage，不落盘仓库、不经第三方中转服务器。

import { parseBriefingAnchors } from "../analysis/analyzer";
import { REPLAY_AGENT_TOOL_SCHEMAS, type AgentToolSchema } from "../analysis/agent-tools";
import {
  buildAssistantPrompt,
  type AgentToolCall,
  type AssistantChunk,
  type AssistantRequest,
  type BriefingAssistantProvider,
} from "./types";

export interface OpenAIAgentConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxSteps: number;
}

export interface LlmProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
}

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", requiresKey: true },
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini", requiresKey: true },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "deepseek/deepseek-chat-v3-0324", requiresKey: true },
  { id: "siliconflow", label: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", defaultModel: "Qwen/Qwen2.5-72B-Instruct", requiresKey: true },
  { id: "ollama", label: "本地 Ollama", baseUrl: "http://localhost:11434/v1", defaultModel: "qwen2.5:14b", requiresKey: false },
];

const CONFIG_STORAGE_KEY = "ba-briefing.llm.config.v1";
const MAX_TOOL_OUTPUT_CHARS = 12_000;

export const DEFAULT_LLM_CONFIG: OpenAIAgentConfig = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-chat",
  maxSteps: 6,
};

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.replace(/\/chat\/completions$/i, "");
}

export function isLocalEndpoint(baseUrl: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(baseUrl.trim());
}

export function loadLlmConfig(): OpenAIAgentConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LLM_CONFIG };
    const parsed = JSON.parse(raw) as Partial<OpenAIAgentConfig>;
    return {
      baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : DEFAULT_LLM_CONFIG.baseUrl,
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
      model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : DEFAULT_LLM_CONFIG.model,
      maxSteps: typeof parsed.maxSteps === "number" && parsed.maxSteps >= 1 && parsed.maxSteps <= 12 ? Math.round(parsed.maxSteps) : DEFAULT_LLM_CONFIG.maxSteps,
    };
  } catch {
    return { ...DEFAULT_LLM_CONFIG };
  }
}

export function saveLlmConfig(config: OpenAIAgentConfig): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({
      baseUrl: normalizeBaseUrl(config.baseUrl),
      apiKey: config.apiKey.trim(),
      model: config.model.trim(),
      maxSteps: Math.min(12, Math.max(1, Math.round(config.maxSteps || 6))),
    }));
  } catch { /* 存储不可用时仅在当前会话生效 */ }
}

export function clearLlmConfig(): void {
  try { localStorage.removeItem(CONFIG_STORAGE_KEY); } catch { /* ignore */ }
}

interface ChatCompletionToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatCompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChatCompletionToolCall[];
  tool_call_id?: string;
}

interface ChatCompletionResponse {
  choices?: {
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ChatCompletionToolCall[];
    };
    finish_reason?: string | null;
  }[];
  error?: { message?: string; type?: string; code?: string };
}

function toOpenAITools(schemas: readonly AgentToolSchema[]) {
  return schemas.map(s => ({
    type: "function" as const,
    function: {
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    },
  }));
}

function safeJsonParse(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function serializeToolOutput(output: unknown): string {
  const json = JSON.stringify(output);
  if (json.length <= MAX_TOOL_OUTPUT_CHARS) return json;
  return json.slice(0, MAX_TOOL_OUTPUT_CHARS) + `…[已截断，原始长度 ${json.length} 字符]`;
}

function describeFetchError(err: unknown, url: string): string {
  if (err instanceof DOMException && err.name === "AbortError") return "已中止本次生成。";
  if (err instanceof Error && err.name === "AbortError") return "已中止本次生成。";
  if (err instanceof TypeError) {
    return `网络请求被拦截或无法连通（${url}）。浏览器直连第三方 API 若无 CORS 头会被拦截，可改用支持浏览器 CORS 的接口（如 OpenRouter / 硅基流动 / DeepSeek / 本地 Ollama）或自建反代。`;
  }
  return err instanceof Error ? err.message : String(err);
}

function describeHttpError(status: number, bodyText: string): string {
  let detail = "";
  try {
    const parsed = JSON.parse(bodyText) as ChatCompletionResponse;
    if (parsed.error?.message) detail = `：${parsed.error.message}`;
  } catch {
    if (bodyText.trim()) detail = `：${bodyText.trim().slice(0, 160)}`;
  }
  if (status === 401 || status === 403) return `鉴权失败（HTTP ${status}），请检查 API Token 是否有效${detail}`;
  if (status === 404) return `接口或模型不存在（HTTP 404），请检查 Base URL（通常以 /v1 结尾）与 Model 名称${detail}`;
  if (status === 429) return `触发接口限流或余额不足（HTTP 429）${detail}`;
  return `接口返回 HTTP ${status}${detail}`;
}

export class OpenAIAgentProvider implements BriefingAssistantProvider {
  readonly id = "openai-compatible";
  readonly label: string;

  constructor(
    private readonly config: OpenAIAgentConfig,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {
    this.label = config.model ? `AI 助手 · ${config.model}` : "OpenAI 兼容助手";
  }

  isConfigured(): boolean {
    const base = normalizeBaseUrl(this.config.baseUrl);
    if (!base || !this.config.model.trim()) return false;
    return Boolean(this.config.apiKey.trim()) || isLocalEndpoint(base);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey.trim()) h.Authorization = `Bearer ${this.config.apiKey.trim()}`;
    return h;
  }

  async testConnection(signal?: AbortSignal): Promise<{ ok: boolean; message: string; modelsCount?: number }> {
    const base = normalizeBaseUrl(this.config.baseUrl);
    if (!base) return { ok: false, message: "请先填写 Base URL。" };
    if (!this.config.apiKey.trim() && !isLocalEndpoint(base)) {
      return { ok: false, message: "请先填写 API Token（仅本地 localhost 端点可留空）。" };
    }
    const url = `${base}/models`;
    try {
      const res = await this.fetchImpl(url, { method: "GET", headers: this.headers(), signal });
      const text = await res.text();
      if (!res.ok) return { ok: false, message: describeHttpError(res.status, text) };
      let count: number | undefined;
      try {
        const json = JSON.parse(text) as { data?: unknown[] };
        if (Array.isArray(json.data)) count = json.data.length;
      } catch { /* ignore */ }
      return {
        ok: true,
        modelsCount: count,
        message: count !== undefined ? `连接成功，端点返回 ${count} 个可用模型。` : "连接成功，接口鉴权通过。",
      };
    } catch (err) {
      return { ok: false, message: describeFetchError(err, url) };
    }
  }

  private async requestCompletion(
    messages: ChatCompletionMessage[],
    tools: ReturnType<typeof toOpenAITools> | undefined,
    signal?: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    const base = normalizeBaseUrl(this.config.baseUrl);
    const url = `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model.trim(),
      messages,
      temperature: 0.2,
    };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new Error(describeFetchError(err, url));
    }
    const rawText = await res.text();
    if (!res.ok) throw new Error(describeHttpError(res.status, rawText));
    try {
      return JSON.parse(rawText) as ChatCompletionResponse;
    } catch {
      throw new Error(`接口返回的不是合法 JSON：${rawText.slice(0, 120)}`);
    }
  }

  async *ask(request: AssistantRequest): AsyncIterable<AssistantChunk> {
    if (!this.isConfigured()) {
      yield {
        text: "请先在「接口配置」中填写 Base URL、API Token（本地 Ollama 可留空）与 Model 名称。",
        done: true,
      };
      return;
    }

    const { system, user } = buildAssistantPrompt(request);
    const messages: ChatCompletionMessage[] = [{ role: "system", content: system }];
    if (request.history?.length) {
      for (const turn of request.history.slice(-8)) {
        if (!turn.content.trim()) continue;
        messages.push({ role: turn.role, content: turn.content });
      }
    }
    messages.push({ role: "user", content: user });

    const toolkit = request.toolkit;
    const schemas = request.tools ?? REPLAY_AGENT_TOOL_SCHEMAS;
    const tools = toolkit ? toOpenAITools(schemas) : undefined;
    const maxSteps = Math.min(12, Math.max(1, request.loop?.maxSteps ?? this.config.maxSteps ?? 6));
    const perspective = request.loop?.perspective ?? "omniscient";
    const allowControl = request.loop?.allowControl ?? request.loop?.allowCameraControl ?? true;

    for (let step = 1; step <= maxSteps; step++) {
      yield { status: step === 1 ? "正在调用模型分析战局…" : `Agent Loop 第 ${step} 轮推理…` };
      const data = await this.requestCompletion(messages, tools, request.signal);
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error("模型未返回有效回复（choices 为空）。");

      const calls = msg.tool_calls ?? [];
      if (!calls.length || !toolkit) {
        const finalText = (msg.content ?? "").trim() || (msg.reasoning_content ?? "").trim() || "（模型未输出正文）";
        yield {
          text: finalText,
          anchors: parseBriefingAnchors(finalText),
          done: true,
        };
        return;
      }

      messages.push({
        role: "assistant",
        content: msg.content ?? null,
        tool_calls: calls,
      });

      for (const tc of calls) {
        const parsedArgs = safeJsonParse(tc.function.arguments);
        const callObj: AgentToolCall = {
          id: tc.id || `call_${step}_${tc.function.name}`,
          name: tc.function.name,
          arguments: parsedArgs,
        };
        yield { toolCall: callObj };
        const output = toolkit.executeTool(callObj.name, parsedArgs, { perspective, allowControl });
        yield { toolResult: { callId: callObj.id, name: callObj.name, output } };
        messages.push({
          role: "tool",
          tool_call_id: callObj.id,
          content: serializeToolOutput(output),
        });
      }
    }

    // 达到最大工具步数后，不带工具做最后一次汇总输出，避免半途截断
    yield { status: "正在整理最终结论…" };
    messages.push({
      role: "user",
      content: "你已达到本轮最大工具调用步数，请立即基于已查到的工具结果给出清晰结论与 [mm:ss @ x,z] 跳转锚点。",
    });
    const finalData = await this.requestCompletion(messages, undefined, request.signal);
    const finalText = (finalData.choices?.[0]?.message?.content ?? "").trim() || "已完成工具排查，但模型未生成总结文本。";
    yield {
      text: finalText,
      anchors: parseBriefingAnchors(finalText),
      done: true,
    };
  }
}
