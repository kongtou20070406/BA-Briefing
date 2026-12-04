// 预留的 LLM 复盘助手接口规范。
// 现阶段只定义数据契约、提示词装配和占位实现，不引入任何重量级 SDK，也不写死后端地址。

import type { BriefingBundle, ReplayControlBridge, ReplayJumpTarget } from "../analysis/schema";
import type { AgentToolSchema, ReplayAgentToolkit } from "../analysis/agent-tools";
import { formatBriefingMarkdown } from "../analysis/analyzer";

export interface AssistantFocusWindow {
  tStart: number;
  tEnd: number;
  selectedUnitId?: number | null;
  playerId?: number | null;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentToolResult {
  callId: string;
  name: string;
  output: unknown;
}

export interface AgentLoopConfig {
  /** 单次提问最多允许的多步工具调用轮数，避免死循环。 */
  maxSteps: number;
  /** 限制视角：omniscient 上帝复盘视角，或绑定某位玩家进行无透视推演/教学。 */
  perspective: "omniscient" | { playerId: number };
  /** 是否允许代理通过 focus_camera 主动联动回放镜头。 */
  allowCameraControl: boolean;
}

export interface AssistantRequest {
  bundle: BriefingBundle;
  question: string;
  focus?: AssistantFocusWindow;
  /** 可选多步 Agent Loop 工具箱与预算；传入后代理可按需下钻查时刻/单位/视野。 */
  toolkit?: ReplayAgentToolkit;
  tools?: readonly AgentToolSchema[];
  loop?: Partial<AgentLoopConfig>;
  signal?: AbortSignal;
}

export interface AssistantChunk {
  text?: string;
  toolCall?: AgentToolCall;
  toolResult?: AgentToolResult;
  anchors?: ReplayJumpTarget[];
  done?: boolean;
}

export interface BriefingAssistantProvider {
  readonly id: string;
  readonly label: string;
  /** 是否已在当前环境中就绪（例如用户已填 API Key 或检测到本地端点）。 */
  isConfigured(): boolean;
  ask(request: AssistantRequest): AsyncIterable<AssistantChunk>;
}

/** 给未来接入的任意对话模型构造统一系统上下文，约束引用锚点格式与战争迷雾边界。 */
export function buildAssistantPrompt(request: AssistantRequest): { system: string; user: string } {
  const md = formatBriefingMarkdown(request.bundle, 48);
  const system = [
    "你是《Broken Arrow（断箭）》战术复盘教练，仅依据给出的结构化战局摘要回答，禁止编造未出现的单位、击杀或数值。",
    "当前数据为回放全图实录视角（除非摘要明确注明已启用视野估测），判断走位失误时需考虑玩家在实战中可能存在战争迷雾盲区。",
    "引用关键时刻时请使用 `[mm:ss]` 或 `[mm:ss @ x,z]` 锚点格式，方便回放器一键跳转镜头。",
  ].join("\n");
  const focusNote = request.focus
    ? `\n\n[关注窗口] ${Math.round(request.focus.tStart)}s - ${Math.round(request.focus.tEnd)}s`
      + (request.focus.selectedUnitId ? `，选中单位 #${request.focus.selectedUnitId}` : "")
    : "";
  return { system, user: `${md}${focusNote}\n\n用户问题：${request.question}` };
}

/** 占位实现：未接入大模型前提示用户可先一键复制 Markdown 摘要到外部助手。 */
export class PlaceholderAssistantProvider implements BriefingAssistantProvider {
  readonly id = "placeholder";
  readonly label = "待接入 LLM 复盘助手";
  isConfigured() { return false; }
  async *ask(request: AssistantRequest): AsyncIterable<AssistantChunk> {
    void request;
    yield {
      text: "尚未配置在线或本地 LLM 接入点。你可以先在复盘面板点击「复制战报摘要」粘贴给任意大模型，或后续在此处接入 OpenAI 兼容端点。",
      done: true,
    };
  }
}

export interface AssistantRuntime {
  provider: BriefingAssistantProvider;
  bridge: ReplayControlBridge;
}
